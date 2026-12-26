/**
 * Mock rules, app side. The collector owns the rules; every preloaded process
 * keeps a copy, fed by a long-lived stream from the collector, and matches
 * its calls against it synchronously.
 *
 * - fetch: a mocked call never leaves the process, the wrapper builds the
 *   Response itself.
 * - http/https: the call is pointed at the collector's /__mock endpoint,
 *   which answers with the rule's response. Clients see an ordinary
 *   IncomingMessage either way.
 */
import * as fs from 'fs';
import * as net from 'net';
import { findMock, normalizeMockRules } from '../protocol';
import type { MockRule } from '../protocol';
import { atStart, inBackground, mayUse } from '../runtime';
import { setting } from '../settings';
import { cancelLater, later } from './clock';
import { config } from './shared';

let rules: MockRule[] = [];
let synced = false;
/** The calls that wait for the rules, and the timer that ends their wait. */
let waiting: (() => void)[] = [];
let patience: NodeJS.Timeout | undefined;
/**
 * How long a process's first calls wait for the rules at most. Counted in
 * steps, so that a stretch in which the app is busy, and nothing can arrive,
 * uses up one of them only.
 */
const WAIT_STEPS = 40;
const WAIT_STEP_MS = 50;

function setRules(next: unknown): void {
  if (Array.isArray(next)) rules = next as MockRule[];
  synced = true;
  cancelLater(patience);
  for (const resolve of waiting) resolve();
  waiting = [];
}

/** The rules as they are now. */
export function knownRules(): MockRule[] {
  return rules;
}

/** Whether a call goes out right away, and as it is. */
export function isUntouched(method: string, url: string): boolean {
  return synced && !mockFor(method, url);
}

export function mockFor(method: string, url: string): MockRule | undefined {
  return rules.length === 0 ? undefined : findMock(rules, method, url);
}

/** Go on without the rules when the collector doesn't answer. */
function giveUpAfter(steps: number): void {
  // A regular (ref'd) timer: the caller's fetch is pending, so the process must not exit.
  patience = later(() => (steps > 1 ? giveUpAfter(steps - 1) : setRules(undefined)), WAIT_STEP_MS);
}

/**
 * Until the first sync: a promise that resolves once the rules arrived, or
 * shortly after when the collector doesn't answer. The fetch wrapper waits on
 * it so a process's first calls see the rules too, however long the app took
 * to get to them. After the first sync: undefined, so the wrapper doesn't
 * wait at all.
 */
export function mocksReady(): Promise<void> | undefined {
  if (synced) return undefined;
  if (waiting.length === 0) giveUpAfter(WAIT_STEPS);
  return new Promise((resolve) => waiting.push(resolve));
}

// In HTTP 1.0 the answer is the plain lines, without the length of each piece in between.
const HEAD = [
  'GET /api/mocks/stream HTTP/1.0',
  `host: 127.0.0.1:${config.port}`,
  `x-netbridge-token: ${config.token}`,
  '\r\n',
].join('\r\n');

let retryMs = 500;

/**
 * Get the rules, now and whenever they change. A plain socket, like the one
 * for the events: older versions of Bun and Deno don't end a process that has
 * a response open, whatever its socket is told.
 */
function connect(): void {
  const socket = new net.Socket();
  let buffer = '';
  let refused = false;
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(HEAD));
  socket.on('data', (chunk: string) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      // The collector is gone, and something else has its port.
      if (/^HTTP\/\S+ (?!200)/.test(line)) refused = true;
      if (!line.startsWith('[')) continue; // a header
      retryMs = 500;
      try {
        setRules(JSON.parse(line));
      } catch {
        /* skip a malformed line */
      }
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    setRules(undefined);
    if (!refused) reconnect();
  });
  socket.connect({ host: '127.0.0.1', port: config.port });
  inBackground(socket);
}

let reconnecting = false;
function reconnect(): void {
  if (reconnecting) return;
  reconnecting = true;
  const t = later(() => {
    reconnecting = false;
    connect();
  }, retryMs);
  t.unref?.();
  retryMs = Math.min(retryMs * 2, 10_000);
}

export function startMockSync(): void {
  // `--mocks <file>`: rules known at launch apply from the first call, even
  // the synchronous http ones made before the stream connects.
  const file = setting('NETBRIDGE_MOCKS_FILE');
  if (file && mayUse({ name: 'read', path: file })) {
    try {
      const parsed = normalizeMockRules(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (Array.isArray(parsed)) rules = parsed;
    } catch {
      /* the collector reports a bad file; the stream still syncs */
    }
  }
  atStart(connect);
}
