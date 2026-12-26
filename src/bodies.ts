/**
 * What the collector makes of a body: text where it is text, unpacked, and no
 * longer than the record goes.
 *
 * All of this takes time, for a large body several ms. So it is done in here
 * and not in the app, which hands over the bytes as they came: behind the line
 * of the event, which has a note of them (see capture/transport.ts).
 */
import * as buffer from 'buffer';
import * as zlib from 'zlib';
import { decodeText } from './charset';
import { isGrpc, isProtobuf, unpackFrames } from './grpc';
import { BODY_LIMIT } from './limits';
import { otherCharset } from './protocol';
import type { BodyEncoding } from './protocol';

/** What there is to know of a body besides its bytes. */
export interface BodyNote {
  /** Bytes it had, of which only the first are kept. */
  size: number;
  /** How it is compressed, or its messages are. */
  encoding?: string;
  contentType?: string;
  /** There may be more to it than was seen. */
  isPart?: boolean;
  /** Its bytes would have piled up in the app, and stayed there. */
  isLeftOut?: boolean;
}

/** A body as it came, in as many pieces. */
export interface RawBody {
  chunks: Buffer[];
  note: BodyNote;
}

/** A body as the fields of an event have it. */
export interface CapturedBody {
  body?: string;
  encoding?: BodyEncoding;
  /** What the text was in, when that wasn't UTF-8. */
  charset?: string;
  truncated?: true;
  /** Bytes the whole body had, when it was cut. */
  size?: number;
}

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

/** What comes out of a body when it is unpacked. `cut`: there was more. */
interface Unpacked {
  data: Buffer;
  cut: boolean;
}

/**
 * Undo one coding, as far as needed to fill `limit` bytes. Takes a body whose
 * end is missing too (the flush mode returns what was decoded so far). A few
 * bytes can unpack to gigabytes, so the output is bounded: when it is too
 * large, a shorter piece of the input is tried.
 */
function undo(coding: string, raw: Buffer, limit: number): Unpacked | null {
  const { inflate, finishFlush } = inflater(coding, raw);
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

/** More of them make undici fail the call. */
const MAX_CODINGS = 5;

/**
 * Unpack a body, up to about `limit` bytes. Its content-encoding names the
 * codings in the order they were applied. Null when one of them is unknown,
 * or the bytes aren't what the header says.
 */
export function decompressBody(raw: Buffer, contentEncoding: string, limit: number): Unpacked | null {
  const codings = contentEncoding.toLowerCase().split(',').map((coding) => coding.trim()).filter((coding) => coding && coding !== 'identity');
  if (codings.length === 0 || codings.length > MAX_CODINGS) return null;
  const all: Unpacked = { data: raw, cut: false };
  for (const coding of codings.reverse()) {
    const step = undo(coding, all.data, limit);
    if (!step) return null;
    all.data = step.data;
    all.cut ||= step.cut;
  }
  return all;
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
 * Encode a body for the record: text as it is, anything else as base64. `cut`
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

/** A gRPC body, whose messages are compressed one by one: there can be many that are small, but only as long as they are. */
function inflateMessages(body: Buffer, inflate: (message: Buffer) => { data: Buffer } | null) {
  let room = BODY_LIMIT;
  let cut = false;
  const data = unpackFrames(body, (message) => {
    cut ||= room <= 0;
    const plain = cut ? undefined : inflate(message as Buffer)?.data;
    room -= plain?.length ?? 0;
    return plain;
  });
  return { data: Buffer.from(data), cut };
}

/** A body as event fields; empty when there was none. */
export function readBody(raw: RawBody | undefined): CapturedBody {
  if (!raw) return {};
  const { size: total, encoding, contentType = '', isPart, isLeftOut } = raw.note;
  if (isLeftOut) return { truncated: true, size: total };
  let data = raw.chunks.length === 1 ? raw.chunks[0] : Buffer.concat(raw.chunks);
  let cut = isPart || total > data.length;
  let size = total;
  const inflate = (bytes: Buffer) => decompressBody(bytes, encoding!, BODY_LIMIT);
  const plain = !encoding ? null : isGrpc(contentType) ? inflateMessages(data, inflate) : inflate(data);
  if (plain) {
    // The decoded size, when all of it was decoded.
    if (!cut && !plain.cut) size = plain.data.length;
    cut ||= plain.cut || plain.data.length > BODY_LIMIT;
    data = plain.data.subarray(0, BODY_LIMIT);
  }
  // A part doesn't tell how long the body is.
  return { ...encodeBody(data, cut, contentType), ...(cut && { truncated: true, size: isPart ? undefined : size }) };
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
