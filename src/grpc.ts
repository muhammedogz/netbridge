/**
 * gRPC and protocol buffers, made readable. What the fields of a message are
 * called is in the app's .proto files and not on the wire: read from there, a
 * message has the numbers of its fields.
 *
 * Imported by the browser bundle too, so no Node APIs.
 */
import type { CapturedSide } from './protocol';

/** How a gRPC call can end, by number. */
const CODES = [
  'OK',
  'CANCELLED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED',
];
/** The HTTP status that says the same, as listed with google.rpc.Code. */
const AS_HTTP = [200, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401];

/** How a gRPC call ended. The HTTP status under it is 200 even for a failed one. */
export interface GrpcOutcome {
  /** From 0 (OK) to 16. */
  code: number;
  message?: string;
}

/** `NOT_FOUND`, or `status 42` for one that gRPC doesn't have. */
export function grpcCodeName(code: number): string {
  return CODES[code] ?? `status ${code}`;
}

/** Whether gRPC has a code by that name, in any case. */
export function isGrpcCode(name: string): boolean {
  return CODES.includes(name.toUpperCase());
}

/** The HTTP status that says the same: 404 for NOT_FOUND. */
export function grpcAsHttp(code: number): number {
  return AS_HTTP[code] ?? 500;
}

/** The media type without its parameters. */
const mediaType = (contentType = '') => contentType.split(';')[0].trim().toLowerCase();

/** Whether a content-type is that of gRPC, in any of its forms. */
export function isGrpc(contentType?: string): boolean {
  return /^application\/grpc(?:-web(?:-text)?)?(?:\+|$)/.test(mediaType(contentType));
}

/** A protobuf message on its own, as REST APIs, OpenTelemetry and Connect send it. */
const BARE = /^application\/(?:proto|protobuf|x-protobuf|x-google-protobuf|vnd\.google\.protobuf)$|^application\/.*\+proto(?:buf)?$/;

/** Whether a body is bytes, though a small message can look like text. */
export const isProtobuf = (contentType?: string) => BARE.test(mediaType(contentType));

// ---------------------------------------------------------------------------
// Frames: gRPC puts a flag and the length in front of each message.
// ---------------------------------------------------------------------------

const COMPRESSED = 0x01;
/** In gRPC-Web the trailers come as the last message, and in Connect the end of a stream does. */
const LAST = 0x80 | 0x02;

export interface Frame {
  flag: number;
  data: Uint8Array;
  /** The body ends in the middle of it. */
  cut: boolean;
}

/** The messages in a gRPC body. */
export function framesOf(bytes: Uint8Array): Frame[] {
  const frames: Frame[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 0; at + 5 <= bytes.length; ) {
    const end = at + 5 + view.getUint32(at + 1);
    frames.push({ flag: bytes[at], data: bytes.subarray(at + 5, end), cut: end > bytes.length });
    at = end;
  }
  return frames;
}

/** `bytes` with every compressed message as `inflate` has it. A message it can't read stays as it is. */
export function unpackFrames(bytes: Uint8Array, inflate: (data: Uint8Array) => Uint8Array | undefined): Uint8Array {
  const frames = framesOf(bytes);
  if (!frames.some(({ flag }) => flag & COMPRESSED)) return bytes;
  const plain = frames.map(({ flag, data }) => {
    const inflated = flag & COMPRESSED ? inflate(data) : undefined;
    return inflated ? { flag: flag & ~COMPRESSED, data: inflated } : { flag, data };
  });
  const out = new Uint8Array(plain.reduce((size, { data }) => size + 5 + data.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const { flag, data } of plain) {
    out[at] = flag;
    view.setUint32(at + 1, data.length);
    out.set(data, at + 5);
    at += 5 + data.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Messages. A field comes with its number and with how it is written, which
// leaves open what it is: these are guesses, and good ones for real data.
// ---------------------------------------------------------------------------

type Value = string | number | Message | Value[];
interface Message {
  [field: string]: Value;
}

const MAX_FIELD = 2 ** 29 - 1;
const MAX_DEPTH = 40;

/** As a number, or as text if a number would be rounded. */
const exactly = (n: bigint) => (Number.isSafeInteger(Number(n)) ? Number(n) : String(n));

/** The number that starts at `at`, and where the next field does. */
function varint(bytes: Uint8Array, at: number): [value: number | string, next: number] | undefined {
  let value = 0;
  for (let i = 0; i < 10; i++) {
    const byte = bytes[at + i];
    if (byte === undefined) return undefined;
    if (i < 7) value += (byte & 0x7f) * 2 ** (7 * i);
    if (byte >= 0x80) continue;
    if (i < 7) return [value, at + i + 1];
    let long = 0n;
    for (let j = i; j >= 0; j--) long = (long << 7n) | BigInt(bytes[at + j] & 0x7f);
    // A negative number takes all ten bytes.
    return [exactly(BigInt.asIntN(64, long)), at + i + 1];
  }
  return undefined;
}

/** Fractions have an exponent that no whole number of a usual size does. */
const isFraction = (n: number) => n === 0 || (Math.abs(n) >= 1e-12 && Math.abs(n) < 1e15);

function eightBytes(view: DataView, at: number): Value {
  const fraction = view.getFloat64(at, true);
  // `NaN` or `Infinity`, which JSON has no numbers for.
  if (!Number.isFinite(fraction) && view.getUint32(at, true) === 0) return String(fraction);
  return isFraction(fraction) ? fraction : exactly(view.getBigInt64(at, true));
}

function fourBytes(view: DataView, at: number): Value {
  const fraction = view.getFloat32(at, true);
  return isFraction(fraction) ? shortest(fraction) : view.getInt32(at, true);
}

/** A number of four bytes without the digits that its eight add: 0.1, and not 0.10000000149011612. */
export function shortest(fraction: number): number {
  for (let digits = 6; ; digits++) {
    const short = Number(fraction.toPrecision(digits));
    if (digits >= 9 || Math.fround(short) === fraction) return short;
  }
}

const strictly = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Text of up to so many characters is read faster without the decoder. */
const SHORT = 40;

function asText(bytes: Uint8Array): string | undefined {
  if (bytes.length <= SHORT) {
    let text = '';
    let at = 0;
    while (at < bytes.length && bytes[at] < 0x80) text += String.fromCharCode(bytes[at++]);
    if (at === bytes.length) return text;
  }
  try {
    return strictly.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Text, a message in the message, or bytes: all three are written the same way. */
function guess(bytes: Uint8Array, cut: boolean, depth: number): Value {
  if (bytes.length === 0) return '';
  const found = depth < MAX_DEPTH ? parse(bytes, cut, depth) : undefined;
  // No text looks like a message in a message.
  if (found?.nested) return found.message;
  // Half a character at the end of what was cut.
  let text = asText(bytes);
  for (let back = 1; cut && text === undefined && back <= 3; back++) text = asText(bytes.subarray(0, -back));
  if (text !== undefined) {
    // `hi` could be a message with the number 105 in it, but hardly is.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what tells them apart
    if (!/[\0-\x1f\x7f]/.test(text)) return text;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: all but tabs and line ends
    if (!found && !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return text;
  }
  return found?.message ?? `base64:${toBase64(bytes)}`;
}

/** The fields of a message, or undefined if that isn't one. `nested`: one of them could hold another message. */
function parse(bytes: Uint8Array, cut: boolean, depth: number): { message: Message; nested: boolean } | undefined {
  const message: Message = {};
  const lists = new Set<number>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let nested = false;
  for (let at = 0; at < bytes.length; ) {
    const key = varint(bytes, at);
    if (!key) return cut ? { message, nested } : undefined;
    const field = Math.floor(Number(key[0]) / 8);
    // Zero and negative ones don't exist, and those from 19000 on belong to protobuf itself.
    if (!(field > 0 && field <= MAX_FIELD) || (field >= 19000 && field < 20000)) return undefined;
    at = key[1];
    const left = bytes.length - at;
    let value: Value;
    switch (Number(key[0]) % 8) {
      case 0: {
        const number = varint(bytes, at);
        if (!number) return cut && left < 10 ? { message, nested } : undefined;
        [value, at] = number;
        break;
      }
      case 1:
        if (left < 8) return cut ? { message, nested } : undefined;
        value = eightBytes(view, at);
        at += 8;
        break;
      case 2: {
        const length = varint(bytes, at);
        if (!length) return cut ? { message, nested } : undefined;
        const end = length[1] + Number(length[0]);
        if (!(end >= length[1]) || (end > bytes.length && !cut)) return undefined;
        value = guess(bytes.subarray(length[1], end), end > bytes.length, depth + 1);
        at = Math.min(end, bytes.length);
        nested = true;
        break;
      }
      case 5:
        if (left < 4) return cut ? { message, nested } : undefined;
        value = fourBytes(view, at);
        at += 4;
        break;
      default:
        return undefined; // groups, which nothing has used for twenty years
    }
    // A field that is there more than once is a list.
    if (!(field in message)) message[field] = value;
    else if (lists.has(field)) (message[field] as Value[]).push(value);
    else {
      lists.add(field);
      message[field] = [message[field], value];
    }
  }
  return { message, nested };
}

/** The fields of a message, by their numbers. Undefined if that isn't one. */
export function byNumber(bytes: Uint8Array, cut = false): Message | undefined {
  return parse(bytes, cut, 0)?.message;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * A message as JSON text when nothing is known of its type. gRPC leaves it to
 * the app how to write messages, so it may also be JSON already, or text.
 */
export function unknownAsJson(bytes: Uint8Array, cut = false): string {
  const text = asText(bytes);
  // Nothing in protobuf starts with either of these.
  if (text && /^[[{]/.test(text) && isJson(text)) return text;
  return JSON.stringify(byNumber(bytes, cut) ?? text ?? `base64:${toBase64(bytes)}`);
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array {
  const chars = atob(text);
  const bytes = new Uint8Array(chars.length);
  for (let i = 0; i < chars.length; i++) bytes[i] = chars.charCodeAt(i);
  return bytes;
}

/** The body of gRPC-Web as text: pieces of base64 behind each other, each with an end of its own. */
function fromPieces(text: string): Uint8Array {
  const pieces = (text.match(/[^=\s]+=*/g) ?? []).map((piece) => fromBase64(piece.slice(0, piece.length - (piece.length % 4))));
  const bytes = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
  let at = 0;
  for (const piece of pieces) {
    bytes.set(piece, at);
    at += piece.length;
  }
  return bytes;
}

interface Read {
  /** The messages as JSON: one of them, or a list. */
  json?: string;
  /** Their fields have numbers for names. */
  byNumber?: boolean;
  /** What the server said at the end, for the kinds that have that in the body. */
  last?: string;
}

/** What is in a body of gRPC, Connect or protobuf. Undefined for every other one. */
function read({ headers, body, encoding, truncated = false }: CapturedSide): Read | undefined {
  const type = mediaType(headers?.['content-type']);
  const framed = isGrpc(type) || type.startsWith('application/connect+');
  if (!body || !(framed || isProtobuf(type))) return undefined;
  const inText = type.startsWith('application/grpc-web-text');
  // Where netbridge has the messages from the app itself, they are JSON already.
  if (framed && encoding !== 'base64' && !inText) return { json: body };
  let bytes: Uint8Array;
  try {
    bytes = encoding === 'base64' ? fromBase64(body) : inText ? fromPieces(body) : new TextEncoder().encode(body);
  } catch {
    return undefined;
  }
  if (!framed) {
    const message = parse(bytes, truncated, 0)?.message;
    return message && { json: JSON.stringify(message), byNumber: true };
  }
  const byNumber = !type.endsWith('+json');
  const messages: string[] = [];
  let last: string | undefined;
  for (const { flag, data, cut } of framesOf(bytes)) {
    if (cut && !truncated) return undefined; // something else that says it is gRPC
    if (flag & LAST) {
      last = asText(data);
      continue;
    }
    const readable = !(flag & COMPRESSED);
    const json = readable && !byNumber ? asText(data) : undefined;
    messages.push(json ?? JSON.stringify((readable && parse(data, cut, 0)?.message) || `base64:${toBase64(data)}`));
  }
  if (messages.length === 0) return { last };
  return { json: messages.length === 1 ? messages[0] : `[${messages.join(',')}]`, byNumber, last };
}

/**
 * A body of gRPC, Connect or protobuf as JSON text: the message, or a list
 * when there are more. Undefined for every other body.
 */
export function readMessages(side: CapturedSide): string | undefined {
  return read(side)?.json;
}

/** Whether readMessages() had nothing but numbers to call the fields by. */
export function hasOnlyNumbers(side: CapturedSide): boolean {
  return read(side)?.byNumber ?? false;
}

/** `grpc-message` is percent-encoded UTF-8. */
function decodeMessage(text: string | undefined): string | undefined {
  if (!text) return undefined;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function outcomeIn(headers: Record<string, string> = {}): GrpcOutcome | undefined {
  const status = headers['grpc-status'];
  // Repeated ones were joined.
  const code = status === undefined ? Number.NaN : Number.parseInt(status, 10);
  if (Number.isNaN(code)) return undefined;
  const message = decodeMessage(headers['grpc-message']);
  // Servers on Node say OK twice.
  return message && !(code === 0 && message === 'OK') ? { code, message } : { code };
}

/** `name: value` lines, as gRPC-Web has them for its trailers. */
function linesOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return out;
}

/** The end of a Connect stream: JSON, with an error or without. */
function outcomeOfConnect(text: string): GrpcOutcome {
  const { error } = JSON.parse(text) as { error?: { code?: string; message?: string } };
  if (!error) return { code: 0 };
  const code = CODES.indexOf(String(error.code).toUpperCase().replace('CANCELED', 'CANCELLED'));
  return { code: code < 0 ? 2 : code, ...(error.message && { message: String(error.message) }) };
}

/**
 * How a gRPC call ended, by what the server sent. It says so in the trailers,
 * in the headers when there was nothing else to say, or in gRPC-Web and in a
 * Connect stream at the end of the body.
 */
export function outcomeOf(response: CapturedSide, trailers?: Record<string, string>): GrpcOutcome | undefined {
  const said = outcomeIn(trailers) ?? outcomeIn(response.headers);
  const type = mediaType(response.headers?.['content-type']);
  if (said || !/^application\/(?:grpc-web|connect\+)/.test(type)) return said;
  try {
    const last = read(response)?.last;
    if (last === undefined) return undefined;
    return type.startsWith('application/connect+') ? outcomeOfConnect(last) : outcomeIn(linesOf(last));
  } catch {
    return undefined;
  }
}
