/**
 * The connection that carries a process's events to the collector: one POST
 * to /ingest that stays open, a line of NDJSON per event.
 *
 * - The bodies of a call are no part of that line. It has a note of each, and
 *   their bytes come right behind it, as they are: to unpack a body and to
 *   write it as JSON would take more of the app's time than all the rest.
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
import type { RawBody } from '../bodies';
import { MAX_EVENT_BYTES } from '../limits';
import { deno, inBackground } from '../runtime';
import { setting } from '../settings';
import { cancelLater, later, now } from './clock';

const port = Number(setting('NETBRIDGE_PORT') || 0);
const token = setting('NETBRIDGE_TOKEN') || '';

/**
 * Bytes that may wait for a slow collector. Past it events go without their
 * bodies, past twice that not at all: a debugging tool must never be the
 * reason the app runs out of memory.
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

/** An event, or another message for the collector. */
interface Message {
  reqRaw?: RawBody;
  resRaw?: RawBody;
}

let socket: net.Socket | undefined;
let connected = false;
/** Messages not yet written. */
let batch: Message[] = [];
/** What is held until the connection is up. */
let waiting: (string | Buffer)[] = [];
let waitingBytes = 0;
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
    write(s, joined([HEAD, ...waiting]));
    waiting = [];
    waitingBytes = 0;
  });
  // The collector is gone: drop silently, and try again with a later event.
  s.on('error', () => {});
  s.on('close', () => {
    if (socket !== s) return;
    socket = undefined;
    connected = false;
    waiting = [];
    waitingBytes = 0;
    retryAt = now() + RETRY_MS;
  });
  s.resume();
  s.connect({ host: '127.0.0.1', port });
  inBackground(s);
}

/** In one piece: each write costs the app as much as the rest of an event. */
function joined(pieces: (string | Buffer)[]): string | Buffer {
  if (pieces.length === 1) return pieces[0];
  return Buffer.concat(pieces.map((piece) => (typeof piece === 'string' ? Buffer.from(piece) : piece)));
}

function write(s: net.Socket, data: string | Buffer): void {
  s.write(data, () => (lastProgress = now()));
  // Most of the time the system has taken all of it by now.
  if (s.writableLength === 0 || stallCheck) return;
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

const leftOut = (raw: RawBody | undefined): RawBody | undefined => raw && { chunks: [], note: { size: raw.note.size, isLeftOut: true } };

/** A message without its bodies, for when they would pile up. */
function withoutBodies(message: Message): Message {
  return { ...message, reqRaw: leftOut(message.reqRaw), resRaw: leftOut(message.resRaw) };
}

/** A message as the collector reads it, in pieces. */
function written(message: Message): (string | Buffer)[] {
  const { reqRaw, resRaw } = message;
  const bodies: Buffer[] = [];
  let bytes = 0;
  const noteOf = ({ chunks, note }: RawBody) => {
    const before = bytes;
    for (const chunk of chunks) {
      bodies.push(chunk);
      bytes += chunk.length;
    }
    return { ...note, bytes: bytes - before };
  };
  const notes = { reqRaw: reqRaw && noteOf(reqRaw), resRaw: resRaw && noteOf(resRaw) };
  const line = JSON.stringify(reqRaw || resRaw ? { ...message, ...notes } : message);
  const size = Buffer.byteLength(line) + 1;
  if (size > MAX_EVENT_BYTES) return [];
  const start = `${(size + bytes).toString(16)}\r\n${line}\n`;
  return bytes > 0 ? [start, ...bodies, '\r\n'] : [`${start}\r\n`];
}

function flush(): void {
  const messages = batch;
  batch = [];
  if (!socket && now() >= retryAt) connect();
  if (!socket) return;
  const pieces: (string | Buffer)[] = [];
  let size = 0;
  for (const message of messages) {
    const unsent = (connected ? socket.writableLength : waitingBytes) + size;
    if (unsent > 2 * MAX_UNSENT) break;
    try {
      for (const piece of written(unsent > MAX_UNSENT ? withoutBodies(message) : message)) {
        const last = pieces[pieces.length - 1];
        if (typeof piece === 'string' && typeof last === 'string') pieces[pieces.length - 1] = last + piece;
        else pieces.push(piece);
        size += piece.length;
      }
    } catch {
      /* one that can't be written as JSON: skip it */
    }
  }
  if (size === 0) return;
  if (connected) {
    write(socket, joined(pieces));
  } else {
    waiting.push(...pieces);
    waitingBytes += size;
  }
}

const turnEnd = Promise.resolve();
/**
 * A write costs the app as much as the rest of an event. A few go out right
 * away. In an app that makes hundreds of calls a second they would come one
 * after the other, so from then on there is one every so often, for all that
 * has come together. The wait has to stay short: when a signal ends the
 * process, as test runners do with their workers, what is not written yet is
 * lost.
 */
const WRITES_AT_ONCE = 4;
const WRITE_EVERY_MS = 5;
const HEAD_START_MS = WRITES_AT_ONCE * WRITE_EVERY_MS;
/** The time that the writes until now would have taken at that pace. */
let paidUntil = 0;

/**
 * Queue a line for /ingest: a capture event, or a message such as
 * `{ kind: 'listen' }` that the collector handles on its own. Written at the
 * end of the current turn, after the app's own call went out, or a few ms
 * later while there are many.
 */
export function send(message: object): void {
  if (!port || batch.push(message) > 1) return;
  const time = now();
  // The clock can be set back.
  const ahead = Math.min(Math.max(paidUntil - time, 0), HEAD_START_MS) + WRITE_EVERY_MS;
  paidUntil = time + ahead;
  if (ahead <= HEAD_START_MS) turnEnd.then(sendNow);
  else later(sendNow, ahead - HEAD_START_MS).unref?.();
}

/** Write what there is, instead of a few ms from now. */
function sendNow(): void {
  if (batch.length > 0) flush();
}

/**
 * Have the collector get all there is before anything that the app sends to it
 * from here on. The system holds back what is written until it knows that the
 * last piece has arrived, for up to 40 ms. That saves work, so it only stops
 * for the moment.
 */
export function sendAhead(): void {
  socket?.setNoDelay(true);
  sendNow();
  socket?.setNoDelay(false);
}

const lastWords = new Set<() => void>();

/** Run `fn` when the process ends, before the last events are written. Returns the undo. */
export function atExit(fn: () => void): () => void {
  lastWords.add(fn);
  return () => lastWords.delete(fn);
}

function writeLastEvents(): void {
  for (const fn of [...lastWords]) fn();
  sendNow();
  if (stallCheck) cancelLater(stallCheck);
  // A socket write goes out right away, even now that the event loop has
  // stopped. A connection Node hasn't seen come up yet is up for the system
  // already, so write to that directly. (Windows has no such descriptor.)
  const fd = (socket as unknown as { _handle?: { fd?: number } } | undefined)?._handle?.fd ?? -1;
  if (connected || waiting.length === 0 || fd <= 0) return;
  let rest = Buffer.from(joined([HEAD, ...waiting]) as string);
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
    for (const name of ['error', 'unhandledrejection']) globalThis.addEventListener(name, sendNow);
  }
  // Make room for that listener, or an app that adds ten of its own would
  // see a leak warning it doesn't get without netbridge.
  const max = process.getMaxListeners();
  if (max > 0) process.setMaxListeners(max + 1);
}
