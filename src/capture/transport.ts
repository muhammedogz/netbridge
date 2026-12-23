/**
 * The connection that carries a process's events to the collector: one POST
 * to /ingest that stays open, a line of NDJSON per event.
 *
 * - Events leave as they happen, so what a process did right before it
 *   crashed or called process.exit() still arrives.
 * - They arrive in order: an entry never ends before it starts.
 * - It closes when the process ends, which tells the collector that the
 *   calls still open will never finish.
 * - It is a plain socket, out of reach of the app's global agent and proxy
 *   settings, and unref'd, so it never keeps the process alive.
 */
import * as fs from 'fs';
import * as net from 'net';
import { MAX_EVENT_BYTES } from '../limits';
import { deno, inBackground } from '../runtime';
import { setting } from '../settings';
import { cancelLater, later, nextRound, now } from './clock';

const port = Number(setting('NETBRIDGE_PORT') || 0);
const token = setting('NETBRIDGE_TOKEN') || '';

/**
 * Characters that may wait for a slow collector. Past it events go without
 * their bodies, past twice that not at all: a debugging tool must never be
 * the reason the app runs out of memory.
 */
const MAX_UNSENT = 32 * 1024 * 1024;
/** Wait this long before another try once the collector is gone. */
const RETRY_MS = 1000;
/** A collector that takes nothing for this long is stuck. */
const STALL_MS = 2000;

const HEAD = [
  'POST /ingest HTTP/1.1',
  `host: 127.0.0.1:${port}`,
  'content-type: application/x-ndjson',
  `x-netbridge-token: ${token}`,
  // This request lasts as long as the process does.
  'x-netbridge-live: 1',
  'transfer-encoding: chunked',
  '\r\n',
].join('\r\n');

let socket: net.Socket | undefined;
let connected = false;
/** Events of the current turn, not yet written. */
let batch: object[] = [];
/** Frames held until the connection is up. */
let waiting: string[] = [];
let waitingChars = 0;
let retryAt = 0;
let lastProgress = 0;
let stallCheck: NodeJS.Timeout | undefined;

/** Open the connection. Done at startup, so it is up before the first event. */
export function connect(): void {
  if (socket || !port) return;
  const s = new net.Socket();
  socket = s;
  s.on('connect', () => {
    connected = true;
    write(s, HEAD + waiting.join(''));
    waiting = [];
    waitingChars = 0;
  });
  // The collector is gone: drop silently, and try again with a later event.
  s.on('error', () => {});
  s.on('close', () => {
    if (socket !== s) return;
    socket = undefined;
    connected = false;
    waiting = [];
    waitingChars = 0;
    retryAt = now() + RETRY_MS;
  });
  s.resume();
  s.connect({ host: '127.0.0.1', port });
  inBackground(s);
}

function write(s: net.Socket, data: string): void {
  if (s.write(data, () => (lastProgress = now())) || stallCheck) return;
  // A write the collector doesn't take keeps the event loop, and with it the
  // process, alive: give up on a collector that is stuck.
  lastProgress = now();
  const check = () => {
    stallCheck = undefined;
    if (s.destroyed || s.writableLength === 0) return;
    if (now() - lastProgress >= STALL_MS) s.destroy();
    else schedule();
  };
  const schedule = () => {
    stallCheck = later(check, STALL_MS);
    stallCheck.unref?.();
  };
  schedule();
}

/** An event without its bodies, for when they would pile up. */
function withoutBodies(message: object): object {
  const m = { ...message } as Record<string, unknown>;
  for (const key of ['reqBody', 'resBody']) {
    if (m[key] === undefined) continue;
    m[key] = undefined;
    m[`${key}Truncated`] = true;
  }
  return m;
}

function flush(): void {
  const messages = batch;
  batch = [];
  if (!socket && now() >= retryAt) connect();
  if (!socket) return;
  let frames = '';
  for (const message of messages) {
    const unsent = (connected ? socket.writableLength : waitingChars) + frames.length;
    if (unsent > 2 * MAX_UNSENT) break;
    try {
      let line = JSON.stringify(unsent > MAX_UNSENT ? withoutBodies(message) : message);
      let size = Buffer.byteLength(line);
      if (size > MAX_EVENT_BYTES) {
        line = JSON.stringify(withoutBodies(message));
        size = Buffer.byteLength(line);
      }
      frames += `${(size + 1).toString(16)}\r\n${line}\n\r\n`;
    } catch {
      /* a body too large to write as JSON: skip the event */
    }
  }
  if (!frames) return;
  if (connected) {
    write(socket, frames);
  } else {
    waiting.push(frames);
    waitingChars += frames.length;
  }
}

const turnEnd = Promise.resolve();
/** Writes a round of the event loop may make. Each costs as much as the rest of an event. */
const WRITES_PER_ROUND = 4;
let writes = 0;

function endRound(): void {
  writes = 0;
  if (batch.length) flush();
}

/**
 * Queue a line for /ingest: a capture event, or a message such as
 * `{ kind: 'listen' }` that the collector handles on its own. Written at the
 * end of the current turn, after the app's own call went out. When hundreds
 * of calls end in one round of the event loop, most go out together after it.
 */
export function send(message: object): void {
  if (!port || batch.push(message) > 1) return;
  if (writes === 0) {
    const round = nextRound(endRound);
    // Up to version 2.7 Deno never gets to one that is unref'd.
    if (!deno) round.unref();
  }
  writes += 1;
  if (writes <= WRITES_PER_ROUND) turnEnd.then(flush);
}

const lastWords = new Set<() => void>();

/** Run `fn` when the process ends, before the last events are written. Returns the undo. */
export function atExit(fn: () => void): () => void {
  lastWords.add(fn);
  return () => lastWords.delete(fn);
}

function writeLastEvents(): void {
  for (const fn of [...lastWords]) fn();
  if (batch.length) flush();
  if (stallCheck) cancelLater(stallCheck);
  // A socket write goes out right away, even now that the event loop has
  // stopped. A connection Node hasn't seen come up yet is up for the system
  // already, so write to that directly. (Windows has no such descriptor.)
  const fd = (socket as unknown as { _handle?: { fd?: number } } | undefined)?._handle?.fd ?? -1;
  if (connected || waiting.length === 0 || fd <= 0) return;
  let rest = Buffer.from(HEAD + waiting.join(''));
  const deadline = now() + 200;
  while (rest.length > 0 && now() < deadline) {
    try {
      rest = rest.subarray(fs.writeSync(fd, rest));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EAGAIN' && code !== 'ENOTCONN') return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}

function onExit(): void {
  try {
    writeLastEvents();
    // Windows cuts a connection that is still open when the process ends.
    // What the collector hasn't read by then would be lost.
    socket?.destroy();
  } catch {
    /* never break the host app */
  }
}

if (port) {
  process.on('exit', onExit);
  // On Deno that event stays out after Deno.exit(), and after a crash.
  if (deno) {
    globalThis.addEventListener('unload', onExit);
    for (const name of ['error', 'unhandledrejection']) globalThis.addEventListener(name, endRound);
  }
  // Make room for that listener, or an app that adds ten of its own would
  // see a leak warning it doesn't get without netbridge.
  const max = process.getMaxListeners();
  if (max > 0) process.setMaxListeners(max + 1);
}
