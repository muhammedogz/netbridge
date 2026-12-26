/**
 * Shared by the capture layer: config, ids, redaction, and keeping the bytes
 * of a body until an event takes them to the collector.
 */
import type * as httpType from 'http';
import type { RawBody } from '../bodies';
import { withoutJwts } from '../jwt';
import { BODY_LIMIT } from '../limits';
import { REDACTED } from '../protocol';
import type { NetbridgeEvent } from '../protocol';
import { setting } from '../settings';
import { cancelLater, later, now } from './clock';
import { send, sendAhead } from './transport';

export type { NetbridgeEvent };

/** An event as the app sends it. What is in the bodies, and whether it is text at all, the collector finds out. */
export type CapturedEvent = NetbridgeEvent & { reqRaw?: RawBody; resRaw?: RawBody };

export const config = {
  port: Number(setting('NETBRIDGE_PORT') || 0),
  token: setting('NETBRIDGE_TOKEN') || '',
  bodyLimit: BODY_LIMIT,
  redact: setting('NETBRIDGE_REDACT') !== '0',
};

/** What netbridge itself sends requests by. */
let own: { request: typeof httpType.request; agent: httpType.Agent } | undefined;

/**
 * Keep http.request as it is before the http wrapper or the app puts something
 * over it, so that no request of ours is captured. The agent is ours as well:
 * the default one belongs to the app, which may route it through a proxy.
 */
export function keepHttp({ request, Agent }: typeof httpType): void {
  own ??= { request, agent: new Agent() };
}

/** A request of netbridge's own to the collector, or to a server on this machine. */
export function uncapturedRequest(options: httpType.RequestOptions, onResponse?: (res: httpType.IncomingMessage) => void): httpType.ClientRequest {
  // The app may have made an https call only. To load http has keepHttp() called.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (!own) keepHttp(require('http'));
  const { request, agent } = own!;
  return request({ agent, ...options }, onResponse);
}

let counter = 0;
let origin: string | undefined;

/** Worker threads share the pid and count on their own, so they need a mark. A pid comes again, but not at that time. */
function originOfIds(): string {
  // Asked for with the first call: most processes never make one, and this takes a ms.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { threadId } = require('worker_threads') as typeof import('worker_threads');
  return `${process.pid}${threadId ? `t${threadId}` : ''}-${now().toString(36)}`;
}

export function nextId(): string {
  counter += 1;
  origin ??= originOfIds();
  return `${origin}-${counter}`;
}

/**
 * Headers that carry a credential, by name: whatever calls itself an
 * authorization, a cookie, or a token, secret, password or key
 * (`x-goog-api-key`, `private-token`, `apikey`). Counters such as
 * `x-ratelimit-limit-tokens` end differently.
 */
const SECRET_HEADER =
  /(?:authorization|cookie|token|secret|password|passphrase)$|(?:^|[-_])key$|(?:api|access|auth|secret|private|master)key$/;
/** Keys that open nothing, and matter when looking into a cache or a retry. */
const HARMLESS_KEY = /(?:idempotency|dedup\w*|cache|surrogate|partition|routing|sort|object|websocket)[-_]key$/;
/** What a credential looks like in a header of any name. `Bearer realm="…"` asks for one, and is not one. */
const CREDENTIAL = /^(?:basic|bearer)\s+[\w.~+/-]+=*$/i;

/** A header by its name: as it is recorded, and whether what is in it is a credential. */
interface Kind {
  name: string;
  isSecret: boolean;
}

/** An app has the same few names in each of its calls. */
const kinds = new Map<string, Kind>();
const MAX_KINDS = 1000;

function kindOf(key: string): Kind {
  let kind = kinds.get(key);
  if (!kind) {
    const name = key.toLowerCase();
    kind = { name, isSecret: SECRET_HEADER.test(name) && !HARMLESS_KEY.test(name) };
    if (kinds.size >= MAX_KINDS) kinds.clear();
    kinds.set(key, kind);
  }
  return kind;
}

/** `value` without its credentials: all of it by the header's name, or the JWTs in it. */
function redact(isSecret: boolean, value: string): string {
  return isSecret || CREDENTIAL.test(value) ? REDACTED : withoutJwts(value);
}

export function sanitizeHeaders(
  input: Record<string, unknown> | undefined | null
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    const { name, isSecret } = kindOf(key);
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    out[name] = config.redact ? redact(isSecret, text) : text;
  }
  return out;
}

/** Trailers as the event has them: none, rather than an empty list. */
export function asTrailers(headers: Record<string, unknown> | undefined): Record<string, string> | undefined {
  return headers && Object.keys(headers).length > 0 ? sanitizeHeaders(headers) : undefined;
}

/** Headers from the `name: value` lines of a header block, repeated ones joined. */
export function parseHeaderBlock(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of block.split('\r\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    out[name] = name in out ? `${out[name]}, ${value}` : value;
  }
  return out;
}

/**
 * The headers of a message as sent. Those passed straight to writeHead(), or
 * to a request as an array, never show in getHeaders().
 */
export function headerBlock(message: httpType.OutgoingMessage): Record<string, string> {
  const block = (message as unknown as { _header?: unknown })._header;
  // Its first line is the request or the status.
  return typeof block === 'string' ? parseHeaderBlock(block.slice(block.indexOf('\r\n') + 2)) : {};
}

/** `text` without the `user:password@` of the urls in it. */
export function withoutCredentials(text: string): string {
  return text.replace(/(\bhttps?:\/\/)[^\s/?#]*@/gi, '$1');
}

/**
 * What went wrong, in words. fetch hides the reason in `cause`, and a host
 * with two addresses fails with an AggregateError that has no message.
 */
export function errorText(err: unknown, depth = 0): string {
  if (!err || typeof err !== 'object') return withoutCredentials(String(err));
  const e = err as { name?: string; message?: string; code?: unknown; cause?: unknown; errors?: unknown };
  const parts = Array.isArray(e.errors) && depth < 4 ? e.errors.map((x) => errorText(x, depth + 1)).join('; ') : '';
  const text = withoutCredentials(String(e.message || parts || e.code || e.name || 'failed'));
  if (!e.cause || depth >= 4) return text;
  const cause = errorText(e.cause, depth + 1);
  return text.includes(cause) ? text : `${text}: ${cause}`;
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

/** Copies body chunks up to the configured limit, and counts the rest. */
export class BodyCollector {
  private chunks: Buffer[] = [];
  private kept = 0;
  /** Bytes seen, kept or not. */
  total = 0;

  push(chunk: unknown, encoding?: string): void {
    const room = config.bodyLimit - this.kept;
    let part: Buffer;
    if (typeof chunk === 'string') {
      // Honor the stream write encoding (hex/base64/latin1/…) so a non-utf8
      // string body is captured as its real bytes instead of mojibake.
      const enc = (encoding && Buffer.isEncoding(encoding) ? encoding : 'utf8') as BufferEncoding;
      // Two characters make at least one byte in every encoding.
      const start = Buffer.from(chunk.slice(0, Math.max(room, 0) * 2), enc);
      this.total += chunk.length > room * 2 ? Buffer.byteLength(chunk, enc) : start.length;
      if (room <= 0) return;
      part = start.subarray(0, room);
    } else if (chunk instanceof Uint8Array) {
      this.total += chunk.byteLength;
      if (room <= 0) return;
      // A copy: the app may reuse its buffer for the next chunk.
      part = Buffer.from(chunk.subarray(0, room));
    } else return;
    this.chunks.push(part);
    this.kept += part.length;
  }

  /** Count bytes that were there, but that nobody handed over. */
  skip(bytes: number): void {
    this.total += bytes;
  }

  get truncated(): boolean {
    return this.total > this.kept;
  }

  /** The body as it came; undefined when there was none. `encoding`: how it is compressed, or its messages are. */
  raw(encoding?: string, contentType?: string): RawBody | undefined {
    if (this.total === 0) return undefined;
    return { chunks: [...this.chunks], note: { size: this.total, encoding: encoding || undefined, contentType: contentType || undefined } };
  }

  /** Let go of it once it is recorded: an app that keeps its response would keep this copy as well. */
  clear(): void {
    this.chunks = [];
  }
}

/** The messages of one side of a gRPC call as JSON: one, or a list when the method has a stream there. */
export class MessageCollector {
  private readonly body = new BodyCollector();
  private count = 0;

  constructor(private readonly isStream = false) {}

  /** `size`: the bytes that the message has. `json` may stop after `room` characters: no more of it is kept. */
  add(size: number, json: (room: number) => string): void {
    const room = config.bodyLimit - this.body.total;
    if (room < 0) {
      this.body.skip(size);
      return;
    }
    const text = (this.count++ === 0 ? (this.isStream ? '[' : '') : ',') + json(room);
    this.body.push(text);
    if (text.length > room) this.body.skip(Math.max(0, size - text.length));
  }

  /** Count bytes that were there, but that nobody handed over. */
  skip(bytes: number): void {
    this.body.skip(bytes);
  }

  raw(): RawBody | undefined {
    const raw = this.body.raw();
    if (!raw || !this.isStream || this.body.truncated) return raw;
    return { chunks: [...raw.chunks, Buffer.from(']')], note: { size: raw.note.size + 1 } };
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** True for a call that is about to go to the netbridge collector itself. */
export function isOwnTraffic(url: string): boolean {
  if (!config.port) return false;
  const m = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(url);
  const isOwn = m !== null && Number(m[1]) === config.port;
  // The app may ask for the very events that still wait here.
  if (isOwn) sendAhead();
  return isOwn;
}

export function emit(event: CapturedEvent): void {
  send(event);
}

/** A body still arriving this long after its headers is worth showing early. */
const SLOW_BODY_MS = 100;

/**
 * Emit `event` (a `response` phase: status and headers, body still coming)
 * unless the returned cancel runs first, when the body finishes. Fast calls
 * stay at two events; a stream shows up with its status while it runs.
 */
export function announceSlowBody(event: NetbridgeEvent): () => void {
  const timer = later(() => emit(event), SLOW_BODY_MS);
  timer.unref?.();
  return () => cancelLater(timer);
}

/** Byte length of a stream chunk (a Buffer, a Uint8Array or a string). */
export function chunkSize(chunk: unknown): number {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk);
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  return 0;
}

const MAX_CHUNK_POINTS = 200;

/** When each piece of a response body arrived; see `resChunks`. */
export class ChunkTimeline {
  private points: [number, number][] = [];
  private pieces = 0;

  constructor(private readonly start: number) {}

  add(bytes: number, at = now()): void {
    if (!(bytes > 0)) return;
    this.pieces++;
    this.points.push([at - this.start, bytes]);
    if (this.points.length <= MAX_CHUNK_POINTS) return;
    // Halve the resolution: merge neighbours into the later one's time. The
    // first piece stays as it is, since when the body began matters most.
    const merged: [number, number][] = [this.points[0]];
    for (let i = 1; i < this.points.length; i += 2) {
      const a = this.points[i];
      const b = this.points[i + 1];
      merged.push(b ? [b[0], a[1] + b[1]] : a);
    }
    this.points = merged;
  }

  /** The event's fields for it: none for a body that came in one piece. */
  fields(): Pick<NetbridgeEvent, 'resChunks' | 'resPieces'> {
    if (this.points.length < 2) return {};
    return { resChunks: this.points, ...(this.pieces > this.points.length ? { resPieces: this.pieces } : {}) };
  }
}
