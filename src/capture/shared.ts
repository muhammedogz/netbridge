/**
 * Shared by the capture layer: config, ids, redaction, and turning body bytes
 * into what an event can carry.
 *
 * IMPORTANT: this module must save pristine references to anything it needs
 * (http.request) BEFORE the http wrapper patches them, so that netbridge's own
 * traffic is never captured (no feedback loops).
 */
import * as buffer from 'buffer';
import * as http from 'http';
import { threadId } from 'worker_threads';
import * as zlib from 'zlib';
import { decodeText } from '../charset';
import { isGrpc, isProtobuf, unpackFrames } from '../grpc';
import { BODY_LIMIT } from '../limits';
import { REDACTED, otherCharset } from '../protocol';
import type { BodyEncoding, NetbridgeEvent } from '../protocol';
import { setting } from '../settings';
import { cancelLater, later, now } from './clock';
import { send } from './transport';

export type { NetbridgeEvent };

// Pristine references, captured at module load (before any patching): what
// the mock rules use to reach the collector. The agent is netbridge's own;
// the default one belongs to the app, which may route it through a proxy.
export const pristineHttpRequest = http.request;
export const ownAgent = new http.Agent();

export const config = {
  port: Number(setting('NETBRIDGE_PORT') || 0),
  token: setting('NETBRIDGE_TOKEN') || '',
  bodyLimit: BODY_LIMIT,
  redact: setting('NETBRIDGE_REDACT') !== '0',
};

let counter = 0;
/** Worker threads share the pid and count on their own, so they need a mark. */
const origin = `${process.pid}${threadId ? `t${threadId}` : ''}`;

export function nextId(): string {
  counter += 1;
  return `${origin}-${now().toString(36)}-${counter}`;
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
/** Three parts signed, five encrypted; the first is JSON. */
const JWT = /\beyJ[\w-]+(?:\.[\w-]*){2,4}/g;

function isJwt(text: string): boolean {
  try {
    return typeof JSON.parse(Buffer.from(text.split('.')[0], 'base64url').toString()).alg === 'string';
  } catch {
    return false;
  }
}

/** `value` without its credentials: all of it by the header's name, or the JWTs in it. */
function redact(name: string, value: string): string {
  if ((SECRET_HEADER.test(name) && !HARMLESS_KEY.test(name)) || CREDENTIAL.test(value)) return REDACTED;
  return value.includes('eyJ') ? value.replace(JWT, (text) => (isJwt(text) ? REDACTED : text)) : value;
}

export function sanitizeHeaders(
  input: Record<string, unknown> | undefined | null
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    const name = key.toLowerCase();
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    out[name] = config.redact ? redact(name, text) : text;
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
export function headerBlock(message: http.OutgoingMessage): Record<string, string> {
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

type Inflate = (raw: Buffer, options: object) => Buffer;

function inflater(encoding: string, raw: Buffer): { inflate?: Inflate; finishFlush?: number } {
  const c = zlib.constants as unknown as Record<string, number>;
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return { inflate: zlib.gunzipSync, finishFlush: c.Z_SYNC_FLUSH };
    case 'deflate':
      // zlib-wrapped by the standard; some servers leave the wrapper out.
      return { inflate: (raw[0] & 0x0f) === 8 ? zlib.inflateSync : zlib.inflateRawSync, finishFlush: c.Z_SYNC_FLUSH };
    case 'br':
      return { inflate: zlib.brotliDecompressSync, finishFlush: c.BROTLI_OPERATION_FLUSH };
    case 'zstd':
      return { inflate: (zlib as unknown as { zstdDecompressSync?: Inflate }).zstdDecompressSync, finishFlush: c.ZSTD_e_flush };
    default:
      return {};
  }
}

/**
 * Undo a content-encoding, as far as needed to fill `limit` bytes. Takes a
 * body whose end is missing too (the flush mode returns what was decoded so
 * far). A few bytes can unpack to gigabytes, so the output is bounded: when
 * it is too large, a shorter piece of the input is tried. Null when the bytes
 * aren't what the header says. `cut`: there was more.
 */
export function decompressBody(raw: Buffer, contentEncoding: string, limit: number): { data: Buffer; cut: boolean } | null {
  const { inflate, finishFlush } = inflater(contentEncoding.toLowerCase().trim(), raw);
  if (!inflate) return null;
  const maxOutputLength = Math.max(4 * limit, 1024 * 1024);
  for (let size = raw.length; size > 0; size = Math.floor(size / 2)) {
    try {
      const data = inflate(raw.subarray(0, size), { finishFlush, maxOutputLength });
      return data.length > 0 ? { data, cut: size < raw.length } : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') return null;
    }
  }
  return null;
}

/** `buf` up to the last whole UTF-8 character, for a text cut at the limit. */
function wholeCharacters(buf: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, buf.length); back++) {
    const byte = buf[buf.length - back];
    if ((byte & 0xc0) === 0x80) continue; // not a first byte: look further back
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? buf.subarray(0, buf.length - back) : buf;
  }
  return buf;
}

function isUtf8(buf: Buffer): boolean {
  const native = (buffer as unknown as { isUtf8?: (b: Buffer) => boolean }).isUtf8;
  // Before Node 18.14: invalid bytes don't survive the round trip.
  return native ? native(buf) : Buffer.from(buf.toString('utf8')).equals(buf);
}

/**
 * Encode a body for transport: text as it is, anything else as base64. `cut`
 * says the body goes on, so half a character at the end is no sign of binary.
 */
export function encodeBody(buf: Buffer, cut = false, contentType = ''): Pick<CapturedBody, 'body' | 'encoding' | 'charset'> {
  const text = cut ? wholeCharacters(buf) : buf;
  // Binary formats that happen to be valid UTF-8 still contain NUL bytes. A small protobuf message may not.
  if (isUtf8(text) && !text.includes(0) && !isProtobuf(contentType)) return { body: text.toString('utf8'), encoding: 'utf8' };
  const charset = otherCharset(contentType);
  const decoded = charset && decodeText(buf, charset);
  if (decoded && !decoded.includes('\u0000')) return { body: decoded, encoding: 'utf8', charset };
  return { body: buf.toString('base64'), encoding: 'base64' };
}

export interface CapturedBody {
  body?: string;
  encoding?: BodyEncoding;
  /** What the text was in, when that wasn't UTF-8. */
  charset?: string;
  truncated?: true;
  /** Bytes the whole body had, when it was cut. */
  size?: number;
}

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
      this.total += Buffer.byteLength(chunk, enc);
      if (room <= 0) return;
      // Two characters make at least one byte in every encoding.
      part = Buffer.from(chunk.slice(0, room * 2), enc).subarray(0, room);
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

  /** The body as event fields; empty when there was none. `encoding`: how it is compressed, or its messages are. */
  read(encoding = '', contentType = ''): CapturedBody {
    if (this.total === 0) return {};
    let data: Buffer = Buffer.concat(this.chunks);
    let cut = this.truncated;
    let size = this.total;
    const inflate = (bytes: Buffer) => decompressBody(bytes, encoding, config.bodyLimit);
    const plain = !encoding ? null : isGrpc(contentType) ? inflateMessages(data, inflate) : inflate(data);
    if (plain) {
      data = plain.data;
      // The decoded size, when all of it was decoded.
      if (!cut && !plain.cut) size = data.length;
      cut ||= plain.cut;
    }
    if (data.length > config.bodyLimit) {
      data = data.subarray(0, config.bodyLimit);
      cut = true;
    }
    return { ...encodeBody(data, cut, contentType), ...(cut ? { truncated: true as const, size } : {}) };
  }
}

/** A gRPC body, whose messages are compressed one by one: there can be many that are small, but only as long as they are. */
function inflateMessages(body: Buffer, inflate: (message: Buffer) => { data: Buffer } | null) {
  let room = config.bodyLimit;
  let cut = false;
  const data = unpackFrames(body, (message) => {
    cut ||= room <= 0;
    const plain = cut ? undefined : inflate(message as Buffer)?.data;
    room -= plain?.length ?? 0;
    return plain;
  });
  return { data: Buffer.from(data), cut };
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

  read(): CapturedBody {
    const read = this.body.read();
    return this.isStream && read.body !== undefined && !read.truncated ? { ...read, body: `${read.body}]` } : read;
  }
}

/** A captured body as the request part of an event. */
export function asRequestBody(b: CapturedBody) {
  return {
    reqBody: b.body,
    reqBodyEncoding: b.encoding,
    reqBodyCharset: b.charset,
    reqBodyTruncated: b.truncated,
    reqBodySize: b.size,
  };
}

/** A captured body as the response part of an event. */
export function asResponseBody(b: CapturedBody) {
  return {
    resBody: b.body,
    resBodyEncoding: b.encoding,
    resBodyCharset: b.charset,
    resBodyTruncated: b.truncated,
    resBodySize: b.size,
  };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** True for traffic addressed to the netbridge collector itself. */
export function isOwnTraffic(url: string): boolean {
  if (!config.port) return false;
  const m = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(url);
  return m !== null && Number(m[1]) === config.port;
}

export function emit(event: NetbridgeEvent): void {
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
