/**
 * The wire contract between the capture layer, the collector and the web UI.
 *
 * Imported by both the Node side (src/) and the browser bundle (ui-src/), so
 * it must stay free of Node APIs and runtime dependencies.
 */

import { grpcAsHttp, grpcCodeName, outcomeOf, readMessages } from './grpc';
import type { GrpcOutcome } from './grpc';
import { mockAction } from './matching';
import { isWholeJson } from './json';

/**
 * Where an entry came from: an outbound call through fetch, the http or http2
 * module, gRPC or undici's own API, one that Next.js answered without sending
 * it, a replay sent by the collector, or an inbound request the app's server
 * received (recorded once it makes calls of its own).
 */
export type Source = 'fetch' | 'http' | 'http2' | 'grpc' | 'undici' | 'cache' | 'replay' | 'inbound';
export type BodyEncoding = 'utf8' | 'base64';
export type EntryState = 'pending' | 'done' | 'error';

/**
 * One capture event. `start`, then `end` or `error`, share an id. A body that
 * takes a while to arrive (a stream) gets a `response` event in between, once
 * its headers are in, so the entry shows its status while still pending.
 */
export interface NetbridgeEvent {
  /** Unique id shared between the start and end phase of one request. */
  id: string;
  phase: 'start' | 'response' | 'end' | 'error';
  ts: number;
  pid: number;
  source: Source;
  method: string;
  url: string;
  /** For replay entries: the id of the original captured request. */
  replayOf?: string;
  /** The inbound request whose handling made this call. */
  parentId?: string;
  /** How many calls of this request left the buffer before it did. RequestStore counts them. */
  callsDropped?: number;
  /** That it went over HTTP/2, unless the source tells that already. See isHttp2(). */
  http2?: boolean;
  /** The mock rule that answered (or delayed, or failed) this call. */
  mocked?: string;
  /** What that rule did. After a `delay` the answer is the real backend's. */
  mockAction?: MockAction;
  reqHeaders?: Record<string, string>;
  reqBody?: string;
  reqBodyEncoding?: BodyEncoding;
  reqBodyTruncated?: boolean;
  /** Bytes the whole body had, when only its beginning was kept. */
  reqBodySize?: number;
  /** The charset the text of the body was in, when that wasn't UTF-8. */
  reqBodyCharset?: string;
  status?: number;
  statusText?: string;
  /** The requests a followed redirect took, the answered one last (fetch only). */
  hops?: Hop[];
  resHeaders?: Record<string, string>;
  resBody?: string;
  resBodyEncoding?: BodyEncoding;
  resBodyTruncated?: boolean;
  /**
   * Bytes the whole body had, when only its beginning was kept: as received,
   * so the compressed ones for a compressed body.
   */
  resBodySize?: number;
  /** Like `reqBodyCharset`. */
  resBodyCharset?: string;
  /** Headers that came after the body. */
  resTrailers?: Record<string, string>;
  /** How a gRPC call ended. Unless the client itself has told, the response does: see mergeEvent(). */
  grpc?: GrpcOutcome;
  /** The app stopped reading before the body ended: `resBody` is what had arrived. */
  cancelled?: boolean;
  durationMs?: number;
  /** Time to first byte: ms from the start until the response headers arrived. */
  ttfbMs?: number;
  /**
   * When the response body arrived, as [ms since the start, bytes] per piece
   * (wire bytes, so compressed ones for a compressed body). Only for a body
   * that came in more than one piece; long streams are merged down to 200.
   */
  resChunks?: [number, number][];
  /** How many pieces there were, when `resChunks` holds merged ones. */
  resPieces?: number;
  /** JWTs in the request headers, decoded at capture (before redaction). */
  reqTokens?: DecodedToken[];
  /** For an inbound Next.js server action: which one, from the app's build manifest. */
  serverAction?: ServerAction;
  /** The lines of the app that made the call, the innermost first (see CodeLine). */
  stack?: CodeLine[];
  /**
   * For a call that Next.js answered without sending it (source `cache`): it
   * had the answer in its cache (`hit`), or gave this one what came of an equal
   * call of the same render (`shared`), which can be an error.
   */
  cache?: 'hit' | 'shared';
  /** Why the cache had it, in the words of Next.js: `revalidate: 60`. */
  cacheReason?: string;
  error?: string;
}

/**
 * A line of source code: the app's, or that of a package when none of the
 * app's was on the stack.
 */
export interface CodeLine {
  /** Path as seen from where netbridge was started, with forward slashes. */
  file: string;
  /** Left out when only the file is known. */
  line?: number;
  column?: number;
  /** The function it is in: `getUser`, `UsersService.findAll`. */
  name?: string;
}

/** A line of code the way editors and terminals take it: `lib/user.ts:3`, or `lib/user.ts:3:27` with the column. */
export function codePlace({ file, line, column }: CodeLine, withColumn = false): string {
  return [file, line, withColumn && line ? column : undefined].filter((part) => part !== undefined).join(':');
}

/**
 * Whether `text` names a line of code: part of its path or of its function's
 * name, or with a number at the end that very line. `user.ts`, `app/page.tsx:12`
 * and `getUser` all do, and so does the absolute path that an editor copies.
 * `exact` asks for the whole path or name, or for all in a folder: `lib/`.
 */
export function madeFrom({ file, line, name = '' }: CodeLine, text: string, exact = false): boolean {
  // A number that is still to come, `user.ts:`, asks for nothing.
  const [, given, number] = /^(.*?)(?::(\d*))?(?::\d*)?$/s.exec(text.toLowerCase().replace(/\\/g, '/')) as RegExpExecArray;
  if (number && line !== Number(number)) return false;
  const wanted = given.replace(/^\.\//, '');
  const path = file.toLowerCase();
  // Files are known by their path from where netbridge was started.
  if (/^(?:[a-z]:)?\//.test(wanted) && wanted.endsWith(`/${path.replace(/^(?:\.\.\/)+/, '')}`)) return true;
  const isFolder = wanted.endsWith('/');
  const has = (value: string) => (exact ? value === wanted || (isFolder && value.startsWith(wanted)) : value.includes(wanted));
  return has(path) || (!number && has(name.toLowerCase()));
}

/**
 * Text for madeFrom(), given the full path of a file in or next to `cwd`, the
 * folder netbridge was started in: the path its lines have, which is to be
 * that very file. Anything else stays as it is. A full path from elsewhere,
 * such as from outside of the container, still finds a file by its end.
 */
export function seenFrom(cwd: string, asked: string): { text: string; exact: boolean } {
  // Stack traces have the files of ES modules as `file:///repo/lib/user.ts`.
  const text = asked.replace(/^file:\/\/(?:\/(?=[a-z]:))?/i, '');
  const [here, given] = [cwd, text].map((path) => path.replace(/\\/g, '/'));
  const folder = here.slice(here.lastIndexOf('/') + 1);
  const above = here.slice(0, -folder.length);
  if (!folder || above === '/' || !given.toLowerCase().startsWith(above.toLowerCase())) return { text, exact: false };
  const path = given.slice(above.length);
  const inside = path.toLowerCase().startsWith(`${folder.toLowerCase()}/`);
  return { text: inside ? path.slice(folder.length + 1) : `../${path}`, exact: true };
}

/** Why no request went out for a call that a cache answered; empty for one that did go out. */
export function cacheText({ cache, cacheReason }: Pick<NetbridgeEvent, 'cache' | 'cacheReason'>): string {
  if (!cache) return '';
  if (cache === 'shared') return 'answered along with an equal call of the same render: no request of its own went out';
  return `answered by Next.js from its cache${cacheReason ? ` (${cacheReason})` : ''}: no request went out`;
}

/** One request of a redirect chain. */
export interface Hop {
  method: string;
  url: string;
  status?: number;
}

export type MockAction = 'response' | 'fail' | 'delay';

/**
 * How a call ends when its process does. One that got an answer keeps it,
 * with as much of the body as had arrived.
 */
export function processEnded(call: { status?: number }): Pick<NetbridgeEvent, 'phase' | 'error' | 'cancelled'> {
  return call.status === undefined
    ? { phase: 'error', error: 'the process ended before a response came' }
    : { phase: 'end', cancelled: true };
}

/** A Next.js server action: its id, and its export name and file when the build manifest has them. */
export interface ServerAction {
  id: string;
  name?: string;
  file?: string;
}

/** A JWT found in a header: its JOSE header and claims. Never the signature. */
export interface DecodedToken {
  /** The header it came in, lowercased: `authorization`, `dpop`, … */
  header: string;
  /** The auth scheme in front of it, such as `Bearer` or `DPoP`. */
  scheme?: string;
  jose: Record<string, unknown>;
  claims: Record<string, unknown>;
}

/** A request as the collector stores it: its events merged, plus a state. */
export type Entry = Omit<NetbridgeEvent, 'phase'> & { state: EntryState };

/** GET /api/config: CLI options that shape the UI's starting view. */
export interface ViewConfig {
  /** `--hide` patterns to seed the filter box with. */
  exclude: string[];
  /** When the collector started; tells netbridge runs apart. */
  startedAt: number;
  /** The collector's buffer budget (see DEFAULT_BUFFER_LIMIT). */
  bufferLimit?: number;
  /** The netbridge version serving the UI. */
  version?: string;
  /** Where netbridge was started. */
  cwd?: string;
  /** Started with --shared: nothing can be sent, mocked or cleared from here. */
  shared?: boolean;
}

/** GET /api/health. */
export interface Health {
  app: 'netbridge';
  version: string;
  requests: number;
  /** The collector's clock, in ms: that of a browser on another machine can differ. */
  now: number;
  /** Ports the captured app processes listen on; tells collectors apart. */
  ports?: number[];
  /** Clients that the app has made calls with, but whose calls netbridge can't see. */
  unseen?: string[];
  /** Where netbridge was started, and the command it runs. */
  cwd?: string;
  command?: string;
}

/** What a netbridge with a password (--shared) says to who comes without: the MCP server knows it by that. */
export const PASSWORD_WANTED = 'Basic realm="netbridge", charset="UTF-8"';

/** What netbridge can't see, and why. */
export const LIMITS_URL = 'https://github.com/muhammedogz/netbridge/blob/main/docs/configuration.md#what-it-cant-do';

/** The first port the collector tries, and how many it goes through. */
export const DEFAULT_PORT = 4499;
export const PORT_RANGE = 20;

/** Header values the capture layer hides are replaced with this literal. */
export const REDACTED = '«redacted»';

/** Whether the capture layer hid something in one of these headers. */
export function hasRedacted(headers: Record<string, string> = {}): boolean {
  return Object.values(headers).some((value) => value.includes(REDACTED));
}

const CHARSET = /(\bcharset=["']?)([\w-]+)/i;

/** The charset a content-type names, when that isn't UTF-8. */
export function otherCharset(contentType = ''): string | undefined {
  const name = CHARSET.exec(contentType)?.[2];
  return name && !/^utf-?8$/i.test(name) ? name : undefined;
}

/** The content-type of the same text in UTF-8. */
export function asUtf8(contentType: string): string {
  return contentType.replace(CHARSET, '$1utf-8');
}

/** Most requests the collector (and the UI) keep; the oldest go first. */
export const MAX_ENTRIES = 4000;

/**
 * Default budget for the bodies and headers kept, in characters (about bytes
 * for text; NETBRIDGE_BUFFER_LIMIT overrides it). Past it the oldest entries
 * go, so a session full of large bodies stays bounded in both the collector
 * and the browser tab.
 */
export const DEFAULT_BUFFER_LIMIT = 256 * 1024 * 1024;

/** Every field an event may carry. Anything else on the wire is ignored. */
const EVENT_FIELDS: readonly (keyof Entry)[] = [
  'id',
  'ts',
  'pid',
  'source',
  'method',
  'url',
  'replayOf',
  'parentId',
  'callsDropped',
  'http2',
  'mocked',
  'mockAction',
  'reqHeaders',
  'reqBody',
  'reqBodyEncoding',
  'reqBodyTruncated',
  'reqBodySize',
  'reqBodyCharset',
  'status',
  'statusText',
  'hops',
  'resHeaders',
  'resBody',
  'resBodyEncoding',
  'resBodyTruncated',
  'resBodySize',
  'resBodyCharset',
  'resTrailers',
  'grpc',
  'cancelled',
  'durationMs',
  'ttfbMs',
  'resChunks',
  'resPieces',
  'reqTokens',
  'serverAction',
  'stack',
  'cache',
  'cacheReason',
  'error',
];

/**
 * Fold an event into the entry for its request (created when `existing` is
 * undefined). Only known fields are copied, so a malformed or hostile event
 * cannot plant arbitrary keys (or `__proto__`) on the entry. Mutates and
 * returns `existing` when given.
 */
export function mergeEvent<T extends { id: string; state?: EntryState }>(
  existing: T | undefined,
  event: Partial<NetbridgeEvent> & { id: string }
): T {
  const target = (existing ?? { id: event.id }) as T;
  const settled = target.state === 'done' || target.state === 'error';
  // A `response` event that lands after the end adds nothing new.
  if (event.phase === 'response' && settled) return target;
  const fields = target as unknown as Record<string, unknown>;
  // A call given up on (its process seemed gone) that ended well after all.
  if (event.phase === 'end') {
    delete fields.error;
    delete fields.cancelled;
  }
  for (const key of EVENT_FIELDS) {
    const value = event[key as keyof NetbridgeEvent];
    // A start that lands after the end must not move the entry back in time.
    if (value === undefined || (settled && key === 'ts' && event.phase === 'start')) continue;
    fields[key] = value;
  }
  target.state =
    event.phase === 'error' ? 'error' : event.phase === 'end' ? 'done' : target.state || 'pending';
  if (target.state === 'done' && !fields.grpc) {
    const grpc = outcomeOf(sideOf(target, 'response'), (target as Partial<Entry>).resTrailers);
    if (grpc) fields.grpc = grpc;
  }
  if (event.phase === 'end' && fields.cancelled && hasWholeJson(sideOf(target, 'response'))) delete fields.cancelled;
  return target;
}

/**
 * A parser stops at the last bracket. If the length wasn't known, the server
 * still has to say that this was all, which few apps wait for.
 */
function hasWholeJson({ headers, body, encoding, truncated }: CapturedSide): boolean {
  if (!body || truncated || encoding === 'base64') return false;
  return /^[^;]*[/+]json\s*(;|$)/i.test(headers?.['content-type'] ?? '') && isWholeJson(body);
}

/** One side of a call: the headers, and the body as it was kept. */
export interface CapturedSide {
  headers?: Record<string, string>;
  body?: string;
  encoding?: BodyEncoding;
  truncated?: boolean;
}

export function sideOf(e: Partial<Entry>, side: 'request' | 'response'): CapturedSide {
  return side === 'request'
    ? { headers: e.reqHeaders, body: e.reqBody, encoding: e.reqBodyEncoding, truncated: e.reqBodyTruncated }
    : { headers: e.resHeaders, body: e.resBody, encoding: e.resBodyEncoding, truncated: e.resBodyTruncated };
}

/** A body as text to read or to search: the messages of gRPC and protobuf as JSON, others as they are. Undefined for bytes. */
export function readableBody(side: CapturedSide): string | undefined {
  return readMessages(side) ?? (side.encoding === 'base64' ? undefined : side.body);
}

/** Whether a call is known to have gone over HTTP/2. */
export function isHttp2({ source, http2 = false }: Pick<Entry, 'source' | 'http2'>): boolean {
  return http2 || source === 'http2' || source === 'grpc';
}

/** What is behind the url of a call over a Unix socket: `http://unix:/run/app.sock:/path`. */
export function overSocket(url: string): { socket: string; path: string } | undefined {
  const [, socket, path] = /^https?:\/\/unix:(.+?):(\/.*)$/s.exec(url) ?? [];
  return socket ? { socket, path } : undefined;
}

type WithStatus = Pick<Partial<Entry>, 'status' | 'grpc'>;

/** The HTTP status that says how a call went. gRPC has 200 even for one that failed, and a code of its own. */
export function statusOf({ status, grpc }: WithStatus): number | undefined {
  return grpc ? grpcAsHttp(grpc.code) : status;
}

/** `404`, or for gRPC the name of its code: `NOT_FOUND`. */
export function statusName({ status, grpc }: WithStatus): string {
  return grpc ? grpcCodeName(grpc.code) : String(status ?? '');
}

/** What the server had to say about its status: `Not Found`, or the message of a gRPC call. */
export function statusReason({ statusText, grpc }: WithStatus & Pick<Partial<Entry>, 'statusText'>): string {
  return (grpc ? grpc.message : statusText) ?? '';
}

/** Bytes a string takes in UTF-8, without encoding it. */
export function utf8Length(s: string): number {
  let bytes = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) {
      bytes += 1;
      continue;
    }
    bytes += 2;
    // A surrogate pair is two units and four bytes.
    if ((c & 0xfc00) === 0xd800 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
  }
  return bytes;
}

/** Bytes in a captured body as stored: decoded, and cut at the limit. */
export function storedBytes(body: string | undefined, encoding?: BodyEncoding): number {
  if (!body) return 0;
  if (encoding !== 'base64') return utf8Length(body);
  return Math.floor((body.length * 3) / 4) - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0);
}

type Sized = { resBody?: string; resBodyEncoding?: BodyEncoding; resBodySize?: number };

/**
 * Bytes a response body had. A cut body that was compressed on the wire has
 * only its compressed size on record, which can be less than what was kept.
 */
export function responseSize(e: Sized): number {
  return Math.max(storedBytes(e.resBody, e.resBodyEncoding), e.resBodySize ?? 0);
}

/** Why one side of an entry has no body to show. */
export function noBody(e: Partial<Entry>, side: 'request' | 'response'): string {
  if (e.source === 'inbound') return '(not captured: netbridge keeps no bodies of inbound requests)';
  if (side === 'response' && e.state === 'pending') return '(not here yet)';
  // undici before version 7 doesn't hand bodies out.
  const declared = Number((side === 'request' ? e.reqHeaders : e.resHeaders)?.['content-length']) > 0;
  return declared && !(side === 'response' && e.method === 'HEAD') ? '(not captured)' : '(none)';
}

/** An entry without its headers and bodies: what lists and the overlay need. */
export type EntrySummary = Pick<
  Entry,
  | 'id'
  | 'ts'
  | 'pid'
  | 'source'
  | 'method'
  | 'url'
  | 'state'
  | 'status'
  | 'statusText'
  | 'durationMs'
  | 'ttfbMs'
  | 'error'
  | 'parentId'
  | 'mocked'
  | 'mockAction'
  | 'replayOf'
  | 'serverAction'
  | 'grpc'
  | 'cancelled'
  | 'stack'
  | 'cache'
  | 'cacheReason'
> & {
  /** Bytes the response body had, see responseSize(). */
  resBodySize?: number;
  /** See callKey(). */
  key: string;
  /** GraphQL operations, see graphqlOperations(). */
  gql?: string[];
  /** Messages of the GraphQL errors in the response, see graphqlErrors(). */
  gqlErrors?: string[];
  /** What an inbound request was, see inboundKind(). */
  kind?: InboundKind;
};

export function summarize(e: Entry): EntrySummary {
  return {
    id: e.id,
    ts: e.ts,
    pid: e.pid,
    source: e.source,
    method: e.method,
    url: e.url,
    state: e.state,
    status: e.status,
    statusText: e.statusText,
    durationMs: e.durationMs,
    ttfbMs: e.ttfbMs,
    error: e.error,
    parentId: e.parentId,
    mocked: e.mocked,
    mockAction: e.mockAction,
    replayOf: e.replayOf,
    grpc: e.grpc,
    cancelled: e.cancelled,
    kind: inboundKind(e),
    serverAction: e.serverAction,
    stack: e.stack,
    cache: e.cache,
    cacheReason: e.cacheReason,
    resBodySize: e.resBody == null && e.resBodySize == null ? undefined : responseSize(e),
    key: callKey(e),
    ...graphqlFields(e),
  };
}

/** `gql` and `gqlErrors` for a GraphQL call; nothing for any other. */
export function graphqlFields(e: Partial<Entry> & Pick<Entry, 'method' | 'url'>): Pick<EntrySummary, 'gql' | 'gqlErrors'> {
  const gql = graphqlOperations(e);
  if (!gql) return {};
  const gqlErrors = graphqlErrors(e);
  return gqlErrors ? { gql, gqlErrors } : { gql };
}

/** Approximate retained size of an entry: its bodies, headers and url. */
export function entrySize(e: Partial<Entry>): number {
  let n = (e.url?.length ?? 0) + (e.reqBody?.length ?? 0) + (e.resBody?.length ?? 0) + (e.error?.length ?? 0);
  for (const headers of [e.reqHeaders, e.resHeaders, e.resTrailers]) {
    if (!headers) continue;
    for (const k in headers) n += k.length + String(headers[k]).length;
  }
  for (const line of e.stack ?? []) n += line.file.length + 50;
  return n + 200; // fixed fields and bookkeeping
}

// ---------------------------------------------------------------------------
// Mock rules: matched in the app process, edited in the UI and over the API.
// ---------------------------------------------------------------------------

/** A canned response. */
export interface MockResponse {
  status: number;
  /** A list only for `set-cookie`, the one header that can't be joined. */
  headers?: Record<string, string | string[]>;
  body?: string;
  bodyEncoding?: BodyEncoding;
}

/**
 * One mock rule. A matching call waits `delayMs`, then gets `response`, or
 * fails like a network error when `fail` is set, or else goes out as usual
 * (a delay-only rule).
 */
export interface MockRule {
  id: string;
  enabled: boolean;
  /** Upper-case method; empty matches any. */
  method: string;
  /** A url substring, or a pattern where `*` matches anything. */
  url: string;
  /** `url` is the whole url, character for character. */
  exact?: boolean;
  delayMs?: number;
  response?: MockResponse;
  /** Error message for a simulated network failure. */
  fail?: string;
}

export { findMock, mockAction, mockMatches } from './matching';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FRAMING_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']);
const RULE_FIELDS = new Set(['id', 'enabled', 'method', 'url', 'exact', 'delayMs', 'response', 'fail']);
const RESPONSE_FIELDS = new Set(['status', 'headers', 'body', 'bodyEncoding']);
/** What gets written next to the url by mistake, and where it belongs. */
const MISPLACED: Record<string, string> = { status: 'response.status', headers: 'response.headers', body: 'response.body', delay: 'delayMs' };

/** A number, also one written as a string; NaN for anything else. */
function numberFrom(value: unknown): number {
  if (typeof value === 'string' && value.trim()) return Number(value);
  return typeof value === 'number' ? value : Number.NaN;
}

/** The headers of a mocked response, checked; a string is an error message. */
function mockHeaders(raw: unknown): Record<string, string | string[]> | string {
  const headers: Record<string, string | string[]> = {};
  if (raw == null) return headers;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'response.headers must be an object';
  for (const [k, v] of Object.entries(raw)) {
    if (!HEADER_NAME.test(k)) return `invalid header name: ${JSON.stringify(k)}`;
    const values: unknown[] = Array.isArray(v) ? v : [v];
    if (values.some((x) => x === null || typeof x === 'object')) return `header ${JSON.stringify(k)} must be a string`;
    const texts = values.map(String);
    // What Node and fetch accept in a header value: tab, printable ASCII and
    // Latin-1. Anything else would throw when sent.
    if (texts.some((text) => /[^\t\x20-\x7e\x80-\xff]/.test(text))) return `invalid header value for ${JSON.stringify(k)}`;
    // The body is stored decoded and sent as is: framing headers copied from
    // a captured response would describe bytes that aren't sent.
    const name = k.toLowerCase();
    if (FRAMING_HEADERS.has(name)) continue;
    headers[name] = name === 'set-cookie' && texts.length > 1 ? texts : texts.join(', ');
  }
  return headers;
}

/**
 * Validate a rule as written in a mocks file or sent to the API. Missing
 * fields get defaults (enabled, any method); anything malformed is an error
 * message, not a half-working rule.
 */
export function normalizeMockRule(raw: unknown, fallbackId: string): MockRule | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'a rule must be an object';
  const r = raw as Record<string, unknown>;
  for (const [field, place] of Object.entries(MISPLACED)) {
    if (r[field] !== undefined) return `"${field}" is not a field of a rule: use ${place}`;
  }
  const url = typeof r.url === 'string' ? r.url.trim() : '';
  if (!url) return 'url is required (a substring, or a pattern with *)';
  if (r.method != null && typeof r.method !== 'string') return 'method must be a string';
  for (const flag of ['enabled', 'exact']) {
    if (r[flag] != null && typeof r[flag] !== 'boolean') return `${flag} must be true or false`;
  }
  const method = (r.method ?? '').trim().toUpperCase();
  if (method && method !== '*' && !/^[A-Z][A-Z-]*$/.test(method)) return `invalid method: ${method}`;
  const rule: MockRule = {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : fallbackId,
    enabled: r.enabled !== false,
    method: method === '*' ? '' : method,
    url,
  };
  if (r.exact === true) rule.exact = true;
  if (r.delayMs != null) {
    const ms = numberFrom(r.delayMs);
    if (!(ms >= 0 && ms <= 120_000)) return 'delayMs must be a number between 0 and 120000';
    if (ms > 0) rule.delayMs = Math.round(ms);
  }
  if (r.fail != null && r.fail !== false) {
    rule.fail = typeof r.fail === 'string' && r.fail.trim() ? r.fail.trim() : 'mocked network failure';
  }
  if (r.response != null) {
    if (rule.fail) return 'a rule either responds or fails, not both';
    const res = r.response as Record<string, unknown>;
    if (typeof res !== 'object' || Array.isArray(res)) return 'response must be an object';
    const odd = Object.keys(res).find((field) => !RESPONSE_FIELDS.has(field));
    if (odd) return `response has no field "${odd}": it takes ${[...RESPONSE_FIELDS].join(', ')}`;
    const status = res.status == null ? 200 : numberFrom(res.status);
    if (!Number.isInteger(status) || status < 200 || status > 599) return 'response.status must be 200–599';
    const headers = mockHeaders(res.headers);
    if (typeof headers === 'string') return headers;
    let body: string | undefined;
    if (res.body != null) {
      // A JSON value is written as a string of JSON: the file stays readable.
      body = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
      if (typeof res.body !== 'string' && !headers['content-type']) headers['content-type'] = 'application/json';
    }
    rule.response = { status, headers };
    if (body !== undefined) {
      rule.response.body = body;
      if (res.bodyEncoding === 'base64') rule.response.bodyEncoding = 'base64';
    }
  }
  // Letting some calls through, ahead of a rule for all of them, is a use of
  // its own. A misspelt field is not.
  const odd = Object.keys(r).find((field) => !RULE_FIELDS.has(field));
  if (odd && mockAction(rule) === 'delay' && !rule.delayMs) {
    return `the rule does nothing: it has no response, fail or delayMs, and "${odd}" is not a field`;
  }
  return rule;
}

/** Normalize a list of rules; the first malformed one is reported. */
export function normalizeMockRules(raw: unknown): MockRule[] | string {
  if (!Array.isArray(raw)) return 'mock rules must be a JSON array';
  const out: MockRule[] = [];
  const ids = new Set<string>();
  // Those written down stay with their rules, whatever is added above them.
  const given = new Set(raw.map((r) => (typeof r?.id === 'string' ? r.id.trim() : '')));
  for (let i = 0; i < raw.length; i++) {
    let n = i + 1;
    while (given.has(`m${n}`) || ids.has(`m${n}`)) n += 1;
    const rule = normalizeMockRule(raw[i], `m${n}`);
    if (typeof rule === 'string') return `rule ${i + 1}: ${rule}`;
    while (ids.has(rule.id)) rule.id += '-';
    ids.add(rule.id);
    out.push(rule);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Call trees: the outbound calls one inbound request made.
// ---------------------------------------------------------------------------

/** FNV-1a: a short, stable fingerprint of a request body. */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Headers that say who asks, for whom, or in which language: another value can get another answer. */
const ASKER_HEADER =
  /(?:authorization|cookie|token|secret|password|key)$|(?:^|[-_])(?:tenant|org|organi[sz]ation|account|user|customer|client|session|company|merchant|team|workspace|project|shop|store|site|realm|subject|language|locale|currency|region)(?:[-_]?(?:id|name|slug|code|domain))?$/;
/** Claims that differ between two tokens of the same user. */
const TOKEN_TIMES = new Set(['exp', 'iat', 'nbf', 'jti']);

type AskerFields = Pick<Entry, 'reqHeaders' | 'reqTokens'>;

/** The headers of ASKER_HEADER, in a fixed order. A JWT counts by its claims, which are known when its header is hidden, too. */
function askerOf({ reqHeaders, reqTokens }: AskerFields): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [key, value] of Object.entries(reqHeaders ?? {})) {
    const name = key.toLowerCase();
    // `accept-language: *` is what fetch adds on its own.
    if (!ASKER_HEADER.test(name) || value === '*') continue;
    const tokens = reqTokens?.filter((t) => t.header === name) ?? [];
    const claims = tokens.map((t) => Object.entries(t.claims).filter(([claim]) => !TOKEN_TIMES.has(claim)).sort(([a], [b]) => (a < b ? -1 : 1)));
    out.push([name, claims.length > 0 ? claims : value]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Whether a header that callKey() goes by was hidden at capture: two calls can differ in it, and nothing here shows that. */
export function hidesAsker(e: AskerFields): boolean {
  return askerOf(e).some(([, value]) => typeof value === 'string' && value.includes(REDACTED));
}

/**
 * What makes two calls the same call: method, url, request body, and the
 * headers that say who asks. The body counts, so GraphQL-style POSTs to one
 * endpoint aren't all "duplicates". Of one that was cut (a long prompt) the
 * length counts too.
 */
export function callKey(e: Pick<Entry, 'method' | 'url'> & AskerFields & { reqBody?: string; reqBodySize?: number }): string {
  const asker = askerOf(e);
  const body = e.reqBody ? ` #${fingerprint(e.reqBody)}${e.reqBodySize ? `/${e.reqBodySize}` : ''}` : '';
  return `${e.method} ${e.url}${body}${asker.length > 0 ? ` @${fingerprint(JSON.stringify(asker))}` : ''}`;
}

/**
 * How many times each call key occurs, for keys that occur more than once.
 * Those a cache answered did not go out again.
 */
export function duplicateCounts(calls: readonly { key: string; source?: Source }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of calls) if (c.source !== 'cache') counts.set(c.key, (counts.get(c.key) ?? 0) + 1);
  for (const [k, n] of counts) if (n < 2) counts.delete(k);
  return counts;
}

/**
 * When a request started. An entry's `ts` is the time of its latest event:
 * the start while pending, the end once settled (minus the duration).
 */
export function startedAt(e: Pick<Entry, 'ts' | 'durationMs' | 'state'>): number {
  return e.state === 'pending' || e.durationMs == null ? e.ts : e.ts - e.durationMs;
}

/**
 * How far a call may seem to overlap the next one and still count as having
 * come first: both times are whole ms, and calls through undici's channels
 * are seen to end a little after the app had the body. Kept short, or calls
 * that did run side by side would be reported as a waterfall.
 */
function stepSlack(durationMs: number): number {
  return Math.min(20, Math.max(2, durationMs * 0.5));
}

type Timed = Pick<Entry, 'ts' | 'durationMs' | 'state'> & { source?: Source };

/**
 * The step each call ran in, from 1. Calls that overlap in time share one:
 * five calls in five steps waited on each other, five in one step ran in
 * parallel. A pending call counts as still running. One answered from a cache
 * is in no step: it takes no time worth saving.
 */
export function stepOfEach<T extends Timed>(calls: readonly T[]): Map<T, number> {
  const spans = calls
    .filter((c) => c.source !== 'cache')
    .map((call) => {
      const start = startedAt(call);
      return { call, start, end: call.state === 'pending' ? Number.POSITIVE_INFINITY : start + (call.durationMs ?? 0) };
    })
    .sort((a, b) => a.start - b.start);
  const steps = new Map<T, number>();
  let step = 0;
  let end = Number.NEGATIVE_INFINITY;
  let slack = 0;
  for (const s of spans) {
    // A call recorded as ending a moment after the next one starts still
    // came first (see stepSlack).
    if (s.start >= end - slack) step += 1;
    steps.set(s.call, step);
    if (s.end > end) {
      end = s.end;
      slack = stepSlack(s.end - s.start);
    }
  }
  return steps;
}

/** How many steps the calls ran in, see stepOfEach(). */
export function callSteps(calls: readonly Timed[]): number {
  return Math.max(0, ...stepOfEach(calls).values());
}

// ---------------------------------------------------------------------------
// JWTs. Decoding only: a token's claims tell why a server turned a call
// away (expired, wrong audience, missing scope); nothing here verifies one.
// ---------------------------------------------------------------------------

const JWT = /^[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*$/;

function base64UrlJson(part: string): unknown {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The JOSE header and claims of a signed JWT (`a.b.c`), or null for anything else. */
export function decodeJwt(token: string): { jose: Record<string, unknown>; claims: Record<string, unknown> } | null {
  if (!JWT.test(token)) return null;
  try {
    const [h, c] = token.split('.');
    const jose = base64UrlJson(h);
    const claims = base64UrlJson(c);
    if (!isObject(jose) || typeof jose.alg !== 'string' || !isObject(claims)) return null;
    return { jose, claims };
  } catch {
    return null;
  }
}

// A cookie header can carry many tokens of its own; it is left alone.
const TOKEN_SKIP = new Set(['cookie', 'set-cookie']);

/** Every JWT in a set of headers, bare or after an auth scheme (`Bearer x.y.z`). */
export function tokensInHeaders(headers: Record<string, unknown> | undefined | null): DecodedToken[] | undefined {
  const out: DecodedToken[] = [];
  for (const [key, raw] of Object.entries(headers ?? {})) {
    const name = key.toLowerCase();
    if (TOKEN_SKIP.has(name) || raw == null) continue;
    const value = String(Array.isArray(raw) ? raw[0] : raw).trim();
    if (!value.includes('.')) continue; // most are done with here
    const m = /^([A-Za-z][\w-]*)\s+(\S+)$/.exec(value);
    const decoded = decodeJwt(m ? m[2] : value);
    if (decoded) out.push({ header: name, ...(m ? { scheme: m[1] } : {}), ...decoded });
  }
  return out.length ? out : undefined;
}

/** The furthest from 1970 a Date can get, in ms. */
const MAX_DATE = 8.64e15;

/**
 * Seconds-since-epoch claim (`exp`, `iat`, `nbf`) as ms. Undefined unless it
 * is a time a Date can hold: some issuers write "never" as 2^63 - 1.
 */
export function claimTime(claims: Record<string, unknown>, name: 'exp' | 'iat' | 'nbf'): number | undefined {
  const v = claims[name];
  return typeof v === 'number' && Math.abs(v * 1000) <= MAX_DATE ? v * 1000 : undefined;
}

export interface TokenTiming {
  /** What was wrong with the token at the time of the call, if anything. */
  bad?: 'token expired' | 'token not valid yet';
  text: string;
}

/** Clocks of an issuer and its users differ a little, and servers allow for it. */
const TOKEN_LEEWAY_MS = 60_000;

function roughly(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** A token's validity at `at`, the time of the call; null when it has no say on it. */
export function tokenTiming(claims: Record<string, unknown>, at: number): TokenTiming | null {
  const exp = claimTime(claims, 'exp');
  const nbf = claimTime(claims, 'nbf');
  if (nbf != null && at < nbf - TOKEN_LEEWAY_MS) {
    return { bad: 'token not valid yet', text: `not valid yet: starts ${roughly(nbf - at)} after this call` };
  }
  if (exp == null) return null;
  return at >= exp
    ? { bad: 'token expired', text: `expired ${roughly(at - exp)} before this call` }
    : { text: `valid for ${roughly(exp - at)} more at the time of this call` };
}

// ---------------------------------------------------------------------------
// GraphQL. Every operation goes to one url, so the list names calls by
// their operation instead (`query GetUser`). Detection reads the request:
// a JSON body with a `query` string (or a persisted query), the same as the
// parameters of a GET, or the bare document as `application/graphql`; a batch
// is an array of the first.
// ---------------------------------------------------------------------------

type GraphqlRequest = { query?: unknown; operationName?: unknown; extensions?: unknown };

/**
 * How a GraphQL document starts: an operation, a fragment, or a bare
 * selection. Plenty of APIs take a `query` that isn't one (search words, SQL,
 * PromQL such as `{job="api"}`), so the field's name alone proves nothing.
 */
const GRAPHQL_START =
  /^[\s,]*(?:(?:query|mutation|subscription)\b\s*(?:[_A-Za-z]\w*)?\s*[({@]|fragment\s+\w+\s+on\s+\w|\{\s*(?:\.\.\.|[_A-Za-z]\w*(?:\s*(?:[{(:@},]|\.\.\.)|\s+[_A-Za-z])))/;

/** A GraphQL document without its comments and the contents of its strings. */
function graphqlSkeleton(query: string): string {
  return query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, (m) => (m[0] === '#' ? '' : '""'));
}

/** `query GetUser` for one GraphQL operation, or null for JSON that isn't one. */
export function graphqlLabel(op: GraphqlRequest): string | null {
  const query = typeof op.query === 'string' ? op.query : undefined;
  const persisted = !!(op.extensions as { persistedQuery?: unknown } | undefined)?.persistedQuery;
  if (!query && !(persisted && typeof op.operationName === 'string')) return null;
  const name = typeof op.operationName === 'string' && op.operationName ? op.operationName : undefined;
  const doc = graphqlSkeleton(query ?? '');
  if (query && !GRAPHQL_START.test(doc)) return null;
  // The named operation's own keyword, else the document's first one. A
  // document that starts with a bare selection has neither.
  const def = name
    ? [...doc.matchAll(/\b(query|mutation|subscription)\s+([_A-Za-z]\w*)/g)].find((m) => m[2] === name)
    : /^[\s,]*\{/.test(doc)
      ? undefined
      : /\b(query|mutation|subscription)\b\s*([_A-Za-z]\w*)?\s*[({@]/.exec(doc);
  const type = def?.[1] ?? 'query';
  const opName = name ?? def?.[2];
  return opName ? `${type} ${opName}` : `${type} (anonymous)`;
}

/** The requests a call may be made of, before a look at whether they are GraphQL. */
function graphqlRequests(e: Parameters<typeof graphqlOperations>[0]): GraphqlRequest[] {
  if (e.method === 'GET') {
    if (!/[?&](?:query|extensions)=/.test(e.url)) return [];
    const { query, operationName, extensions } = Object.fromEntries(new URL(e.url).searchParams);
    return [{ query, operationName, extensions: extensions ? JSON.parse(extensions) : undefined }];
  }
  const body = e.reqBody;
  if (body == null || e.reqBodyEncoding === 'base64') return [];
  if (/^application\/graphql\s*(?:;|$)/i.test(e.reqHeaders?.['content-type'] ?? '')) return [{ query: body }];
  if (!/"(query|persistedQuery)"/.test(body)) return [];
  const parsed = JSON.parse(body) as GraphqlRequest | GraphqlRequest[];
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((op) => op && typeof op === 'object');
}

/** The GraphQL operations a call sent (`query GetUser`), or undefined for other calls. */
export function graphqlOperations(
  e: Pick<Entry, 'method' | 'url' | 'reqHeaders' | 'reqBody' | 'reqBodyEncoding'>
): string[] | undefined {
  try {
    const labels = graphqlRequests(e)
      .map(graphqlLabel)
      .filter((l): l is string => l !== null);
    return labels.length ? labels : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `errors` a GraphQL response carried. GraphQL servers answer 200 even
 * when an operation failed, so the status alone hides it.
 */
export function graphqlErrors(e: Pick<Entry, 'resBody' | 'resBodyEncoding'>): string[] | undefined {
  const body = e.resBody;
  if (body == null || e.resBodyEncoding === 'base64' || !body.includes('"errors"')) return undefined;
  try {
    const parsed = JSON.parse(body) as { errors?: unknown } | { errors?: unknown }[];
    const errors = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((r) => (Array.isArray(r?.errors) ? r.errors : []));
    if (!errors.length) return undefined;
    return errors.map((err) =>
      err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : JSON.stringify(err)
    );
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// What an inbound request was, read from the headers Next.js sends: a full
// page load, a client-side navigation (an RSC request), a prefetch, or a
// server action. Other frameworks' requests are a page or an API call.
// ---------------------------------------------------------------------------

export type InboundKind = 'page' | 'navigation' | 'prefetch' | 'action' | 'api';

export function inboundKind(e: Pick<Entry, 'source' | 'url'> & { reqHeaders?: Record<string, string> }): InboundKind | undefined {
  if (e.source !== 'inbound') return undefined;
  const h = e.reqHeaders ?? {};
  if (h['next-action']) return 'action';
  if (h['next-router-prefetch'] === '1') return 'prefetch';
  if (h.rsc === '1' || /[?&]_rsc=/.test(e.url)) return 'navigation';
  if (h['sec-fetch-dest'] === 'document') return 'page';
  try {
    if (new URL(e.url).pathname.startsWith('/api/')) return 'api';
  } catch {
    /* not a url */
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Per-host numbers: which backend is slow, or failing.
// ---------------------------------------------------------------------------

export interface HostStats {
  host: string;
  calls: number;
  /** Network errors plus 4xx and 5xx answers, and what stands for these in gRPC. */
  failed: number;
  pending: number;
  /** Durations of the settled calls, nearest rank. */
  p50?: number;
  p95?: number;
  max?: number;
  /** Response bytes, see responseSize(). */
  bytes: number;
}

type StatsInput = Pick<Entry, 'source' | 'url' | 'state' | 'status' | 'grpc' | 'durationMs' | 'mockAction'> & Sized;

/** Host and port of a url, without the port that is the default. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function rank(sorted: number[], p: number): number | undefined {
  if (!sorted.length) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * Outbound calls grouped by host, busiest first. Inbound requests, replays
 * and calls answered by a mock rule or a cache are left out: they say nothing
 * about a host.
 */
export function hostStats<T extends StatsInput>(entries: readonly T[], sizeOf: (e: T) => number = responseSize): HostStats[] {
  const groups = new Map<string, { stats: HostStats; durations: number[] }>();
  for (const e of entries) {
    if (e.source === 'inbound' || e.source === 'replay' || e.source === 'cache') continue;
    if (e.mockAction === 'response' || e.mockAction === 'fail') continue;
    const host = hostOf(e.url);
    let g = groups.get(host);
    if (!g) {
      g = { stats: { host, calls: 0, failed: 0, pending: 0, bytes: 0 }, durations: [] };
      groups.set(host, g);
    }
    g.stats.calls += 1;
    if (e.state === 'pending') g.stats.pending += 1;
    else if (e.state === 'error' || (statusOf(e) ?? 0) >= 400) g.stats.failed += 1;
    if (e.state !== 'pending' && e.durationMs != null) g.durations.push(e.durationMs);
    g.stats.bytes += sizeOf(e);
  }
  return [...groups.values()]
    .map(({ stats, durations }) => {
      const sorted = durations.sort((a, b) => a - b);
      return { ...stats, p50: rank(sorted, 50), p95: rank(sorted, 95), max: sorted[sorted.length - 1] };
    })
    .sort((a, b) => b.calls - a.calls || a.host.localeCompare(b.host));
}
