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
import { cancelLater, later, now } from './clock';
import { config } from './shared';

let rules: MockRule[] = [];
let synced = false;
let onSync: (() => void)[] = [];
/** How long a process's first calls wait for the rules at most. */
const SYNC_WAIT_MS = 300;
const syncDeadline = now() + SYNC_WAIT_MS;

function setRules(next: unknown): void {
  if (Array.isArray(next)) rules = next as MockRule[];
  if (!synced) {
    synced = true;
    for (const resolve of onSync) resolve();
    onSync = [];
  }
}

export function mockFor(method: string, url: string): MockRule | undefined {
  return rules.length === 0 ? undefined : findMock(rules, method, url);
}

/**
 * Until the first sync: a promise that resolves once the rules arrived, or
 * shortly after when the collector doesn't answer. The fetch wrapper waits on
 * it so a process's first calls see the rules too. Its timer is a regular
 * (ref'd) one: the caller's fetch is pending, so the process must not exit.
 * After the first sync: undefined, so the wrapper doesn't wait at all.
 */
export function mocksReady(): Promise<void> | undefined {
  if (synced) return undefined;
  return new Promise((resolve) => {
    const t = later(resolve, Math.max(0, syncDeadline - now()));
    onSync.push(() => {
      cancelLater(t);
      resolve();
    });
  });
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
  const t = later(() => setRules(undefined), SYNC_WAIT_MS);
  t.unref?.();
  atStart(connect);
}
