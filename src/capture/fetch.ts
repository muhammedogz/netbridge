/**
 * Wraps globalThis.fetch to capture request/response metadata AND bodies, for
 * every client that is based on it (native fetch, ky, ...).
 *
 * The app gets the response of Node's fetch as it is. Its body is recorded
 * where undici hands it over to fetch (see undici.ts), as it came on the wire.
 * When that isn't to be had, the app gets a copy of the response with a body
 * that is recorded as it passes through: on Bun and Deno, after a redirect,
 * for the answer of a mock rule, and with a dispatcher of the app's in between.
 *
 * Load order matters and works in our favor: the preload runs before the app
 * (and before Next.js patches fetch for caching), so Next wraps OUR wrapper —
 * every real outbound call still flows through us.
 */
import type { RawBody } from '../bodies';
import { mockedBody } from '../charset';
import { mockAction, processEnded, tokensInHeaders } from '../protocol';
import type { CodeLine, Hop, MockResponse, MockRule, NetbridgeEvent } from '../protocol';
import { bun, deno } from '../runtime';
import { asItCame, bunRequest, copyOf, isStreaming, restOf, sendsLengthOfWhole, tellsWhatItSends, typeBlob } from './bunfetch';
import { callSite } from './callsite';
import { cancelLater, later, now } from './clock';
import { type CallAbove, type FetchCall, type Receiver, callsAbove, cameBack, currentParent, currentRequest, outsideFetch, runInFetch } from './context';
import { isUntouched, mockFor, mocksReady } from './mocks';
import {
  BodyCollector,
  type CapturedEvent,
  ChunkTimeline,
  announceSlowBody,
  chunkSize,
  emit,
  errorText,
  isOwnTraffic,
  nextId,
  sanitizeHeaders,
  withoutCredentials,
} from './shared';
import { atExit } from './transport';

export type Fetch = typeof fetch;
/** `dispatcher` is undici's own addition to the options of fetch. */
type Options = RequestInit & { dispatcher?: unknown; duplex?: 'half' };
type Bytes = ReadableStream<Uint8Array>;
type Controller = ReadableStreamDefaultController<Uint8Array> | ReadableByteStreamController;

let web: Pick<typeof globalThis, 'ReadableStream' | 'TransformStream' | 'WritableStream'> | undefined;
/** Node's web streams, whatever the app has put in their place, loaded with the first body that needs them. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const streams = () => (web ??= require('stream/web') as NonNullable<typeof web>);

/**
 * How far ahead of its reader a body is read. For a response, enough to
 * complete the entry of most calls whose body the app never looks at.
 */
const READ_AHEAD = 256 * 1024;

/** The room in a queue of chunks, counted in bytes. */
const readAhead = { highWaterMark: READ_AHEAD, size: (chunk: Uint8Array) => chunk?.byteLength ?? 1 };

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

/** Text or bytes at hand, rather than something to read them from. */
function isPlain(body: unknown): body is string | URLSearchParams | ArrayBuffer | ArrayBufferView {
  return (
    typeof body === 'string' || body instanceof URLSearchParams || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
  );
}

/** A body that can be read only once: a web stream, a Node stream, a generator, … */
function isStream(body: unknown): body is AsyncIterable<unknown> {
  return typeof (body as AsyncIterable<unknown> | undefined)?.[Symbol.asyncIterator] === 'function';
}

/** A body, as far as it has been seen. */
class SeenBody {
  protected readonly collector = new BodyCollector();
  /** That is all there is. */
  complete = false;
  /** Called when `complete` turns true. */
  onComplete: () => void = () => {};

  add = (chunk: unknown): void => this.collector.push(chunk);

  end = (): void => {
    this.complete = true;
    this.onComplete();
  };
}

/** The body of a request. */
class SentBody extends SeenBody {
  /** Stop reading a copy that was made for the record. */
  stop: () => void = () => {};

  known(body: ReturnType<typeof plainBody>): void {
    this.add(body);
    this.end();
  }

  /** More than the record keeps has been seen. */
  get cut(): boolean {
    return this.collector.truncated;
  }

  /** What has been seen. */
  raw(contentType: string): RawBody | undefined {
    const seen = this.collector.raw('', contentType);
    if (seen) seen.note.isPart = !this.complete || undefined;
    return seen;
  }
}

function plainBody(body: string | URLSearchParams | ArrayBuffer | ArrayBufferView): string | Uint8Array {
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

/**
 * The app's stream, copied while fetch reads it. It isn't touched before that:
 * after a connection that never came about the app can send the same one again.
 */
function watched(source: Bytes, body: SentBody): Bytes {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new (streams().ReadableStream)<Uint8Array>(
    {
      async pull(controller) {
        reader ??= source.getReader();
        // A generator may make calls of its own, which are not this one.
        const { done, value } = await outsideFetch(() => reader!.read());
        if (done) {
          body.end();
          controller.close();
        } else {
          body.add(value);
          controller.enqueue(value);
        }
      },
      cancel: (reason) => (reader ?? source).cancel(reason),
    },
    { highWaterMark: 0 }
  );
}

/**
 * Copy the body of a Request, which has to stay the way it is: its length and
 * type go out as headers. fetch passes it on with pipeThrough(), and this puts
 * one more step in between. (A clone() reads on when the call is over, and on
 * Node 18 it never lets go of what it has read.)
 */
function tap(stream: Bytes, body: SentBody): void {
  const { pipeThrough } = Object.getPrototypeOf(stream) as Bytes;
  const through = ((next, options) => {
    const copy = new (streams().TransformStream)<Uint8Array, Uint8Array>(
      {
        transform(chunk, controller) {
          body.add(chunk);
          controller.enqueue(chunk);
        },
        flush: body.end,
      },
      undefined,
      readAhead
    );
    return pipeThrough.call(pipeThrough.call(stream, copy), next, options);
  }) as Bytes['pipeThrough'];
  Object.defineProperty(stream, 'pipeThrough', { value: through, configurable: true });
}

/** Read the body of a call that isn't sent, as the server would have. */
function take(stream: Bytes, body: SentBody, signal: AbortSignal | undefined): void {
  const sink = new (streams().WritableStream)<Uint8Array>({ write: body.add, close: body.end });
  stream.pipeTo(sink, { signal }).catch(() => {});
}

/** Read a body made for the record alone, no further than the record goes. */
async function readUpToLimit(stream: Bytes, body: SentBody): Promise<void> {
  const reader = stream.getReader();
  let stopped = false;
  body.stop = () => {
    stopped = true;
    reader.cancel().catch(() => {});
  };
  while (!body.cut) {
    const { done, value } = await reader.read();
    if (stopped) return;
    if (done) return body.end();
    body.add(value);
  }
  await reader.cancel();
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/** Whether that is an object with nothing to it but what is in it. */
function isBare(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function headersToObject(headers: Described['headers']): Record<string, string> {
  if (isBare(headers)) return headers as Record<string, string>;
  const out: Record<string, string> = {};
  // Only set-cookie comes more than once; the others are joined already.
  headers.forEach((value, key) => {
    out[key] = key in out ? `${out[key]}, ${value}` : value;
  });
  return out;
}

/** What the record needs to know of a Request. */
interface Described {
  url: string;
  method: string;
  headers: Headers | Record<string, string>;
  signal?: AbortSignal;
}

/** A call to be made. */
interface Outgoing {
  request: Described;
  body: SentBody;
  /** The body, when only reading it tells what it is. */
  readonly stream?: Bytes | null;
  /** That stream is the app's own. */
  lent: boolean;
  /** The body is recorded from what the runtime tells of it. */
  told?: boolean;
  /** The body of the response is to stay the way it is sent. */
  packed?: boolean;
  /** Node's own fetch makes the call, and the app gets the response from there. */
  direct?: boolean;
  send(): Promise<Response>;
}

/** A body in a Request of Deno's: a text or bytes as they are, the rest as a stream, with its length when that is known. */
interface HeldBody {
  streamOrStatic: Bytes | { body: string | Uint8Array };
  length: number | null;
}

/** The body in a Request of Deno's. */
function heldBody(request: Request): HeldBody | null | undefined {
  const key = Object.getOwnPropertySymbols(request).find((symbol) => symbol.description === 'request');
  return key && (request as unknown as Record<symbol, { body?: HeldBody | null }>)[key]?.body;
}

/** Whether that is the Request which Node, Bun or Deno came with. */
function isOwnRequest(found: typeof Request): boolean {
  if (bun) return Function.prototype.toString.call(found).includes('[native code]');
  if (deno) return heldBody(new found('http://localhost/')) === null;
  const { stackTraceLimit } = Error;
  try {
    Error.stackTraceLimit = 10;
    new (found as new () => Request)(); // without a url it throws, which shows where it comes from
    return false;
  } catch (err) {
    return String((err as Error)?.stack).includes('node:internal/deps/undici');
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
}

let own: typeof Request | undefined;
let ownHeaders: typeof Headers | undefined;

/**
 * The Request that goes with the fetch the app was started with, which takes
 * no other; undefined when a preload of the app left another in its place.
 * Looked up with the first call, not at the start of every process: on Node
 * it loads all of undici, which takes tens of ms.
 */
function ownRequest(): typeof Request | undefined {
  try {
    if (!own && isOwnRequest(globalThis.Request)) own = globalThis.Request;
  } catch {
    /* not even a class */
  }
  return own;
}

/**
 * The headers in the options of a call, the way a Request has them. Undefined
 * when that takes more than to put names and texts together.
 */
function plainHeaders(given: unknown, Own: typeof Request, type: string | undefined): Record<string, string> | undefined {
  ownHeaders ??= new Own('http://localhost/').headers.constructor as typeof Headers;
  const out: Record<string, string> = {};
  let pairs: unknown[] = [];
  if (given instanceof ownHeaders) pairs = [...(given as Iterable<unknown>)];
  else if (Array.isArray(given)) pairs = given;
  else if (isBare(given)) pairs = Object.entries(given);
  else if (given !== undefined) return undefined;

  const list: [string, string][] = [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return undefined;
    list.push([pair[0].toLowerCase(), pair[1].replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '')]);
  }
  if (type && !list.some(([name]) => name === 'content-type')) list.push(['content-type', type]);
  if (list.length > 1) list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, value] of list) out[name] = Object.hasOwn(out, name) ? `${out[name]}, ${value}` : value;
  return out;
}

/**
 * A call whose arguments are plain texts and bytes, as those of most calls
 * are. There is no question what fetch makes of them, so it gets them just as
 * they are. Undefined for any other call.
 */
export function asGiven(original: Fetch, Own: typeof Request, input: unknown, init: Options | undefined): Outgoing | undefined {
  if (typeof input !== 'string' && !(input instanceof URL)) return undefined;
  if (init != null && !isBare(init)) return undefined;
  const { method = 'GET', headers: givenHeaders, body: given, signal, mode = 'cors' }: Options = init ?? {};
  // `get` becomes GET, but `patch` stays the way it is.
  if (typeof method !== 'string' || !/^[A-Z]+$/.test(method) || mode !== 'cors' || !(given == null || isPlain(given))) return undefined;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (url.username || url.password || !isUntouched(method, url.href)) return undefined;
  const type =
    typeof given === 'string'
      ? 'text/plain;charset=UTF-8'
      : given instanceof URLSearchParams
        ? 'application/x-www-form-urlencoded;charset=UTF-8'
        : undefined;
  const headers = plainHeaders(givenHeaders, Own, type);
  if (!headers) return undefined;
  const body = new SentBody();
  if (given == null) body.end();
  else body.known(plainBody(given));
  const request = { url: url.href, method, headers, signal: signal ?? undefined };
  return { request, body, lent: false, direct: true, send: () => original.call(globalThis, input, init) };
}

/**
 * A call for Node's fetch. It has read its arguments by the time it returns,
 * and apps go on to reuse them. So this makes the Request that fetch would
 * make, now, and both records and sends that one. Throws like fetch does.
 */
function prepare(original: Fetch, Own: typeof Request, input: RequestInfo | URL, init: Options | undefined): Outgoing {
  const plain = asGiven(original, Own, input, init);
  if (plain) return plain;
  const request = new Own(input, init);
  const given: unknown = init?.body;
  const stream = request.body;
  const body = new SentBody();
  const options: Options = {};
  if (init?.dispatcher) options.dispatcher = init.dispatcher;
  // Any option at all makes fetch forget the referrer that came with a Request.
  if (request.referrer !== 'about:client') options.referrer = request.referrer;
  if (request.referrerPolicy) options.referrerPolicy = request.referrerPolicy;

  if (!stream) body.end();
  else if (isPlain(given)) {
    const known = plainBody(given);
    body.known(known);
    // The one of a Request goes through two streams on its way. Bytes can be others by the time they are sent, so they do.
    if (typeof known === 'string') options.body = known;
  } else if (isStream(given)) {
    options.body = watched(stream, body);
    options.duplex = 'half';
  } else tap(stream, body);
  return {
    request,
    body,
    stream,
    lent: isStream(given),
    direct: true,
    send: () => original.call(globalThis, request, options),
  };
}

/** The length of a response's body, by the stream that the app has in its place. */
const lengths = new WeakMap<object, () => number | undefined>();

/**
 * The length that Bun or Deno would send with a stream, if they know one. They
 * may for the body of a response, and Deno does for the one of the request that
 * is being handled. All there is to see of that is that there is something
 * behind the stream.
 */
function lengthOf(stream: object): number | undefined {
  if (bun || lengths.has(stream)) return lengths.get(stream)?.();
  const behind = Object.getOwnPropertySymbols(stream).find((symbol) => symbol.description === '[[resourceBacking]]');
  if (!behind || !(stream as Record<symbol, unknown>)[behind]) return undefined;
  try {
    const inbound = currentRequest();
    const length = inbound?.headers.get('content-length');
    return length && inbound?.body === stream ? Number(length) : undefined;
  } catch {
    return undefined; // a request that is over
  }
}

/** Options that are in the Request by now, and could be something else when fetch reads them. */
const IN_REQUEST = new Set(['method', 'headers', 'body', 'signal', 'duplex']);

/**
 * Record the body in a Request of Bun's or Deno's, unless only its stream tells
 * what that is. To ask for `body` would make a stream of a text, too, which
 * then goes out in chunks instead of with its length.
 */
function seeBody(request: Request, body: SentBody, given?: unknown): boolean {
  const held = deno && heldBody(request);
  if (deno ? !held : /^(?:GET|HEAD)$/.test(request.method)) body.end();
  else if (held && 'body' in held.streamOrStatic) body.known(held.streamOrStatic.body);
  else if (held ? held.length === null : isStreaming(request)) return false;
  else {
    const copy = copyOf(request, given);
    if (copy) void readUpToLimit(copy, body).catch(() => {});
    else body.end();
  }
  return true;
}

/**
 * A call for the fetch of Bun or Deno. As for Node's the Request is made now,
 * and is both recorded and sent.
 */
function prepareElsewhere(original: Fetch, Own: typeof Request, input: RequestInfo | URL, init: Options = {}): Outgoing {
  const given: unknown = init.body;
  const rest = restOf(given);
  const request = bun ? bunRequest(Own, input, rest ? withBody(init, rest) : init) : new Own(input, init);
  const body = new SentBody();
  // Both have options that a Request knows nothing of: `proxy`, `tls`, `client`, …
  const options: Options = Object.fromEntries(Object.entries(init).filter(([name]) => !IN_REQUEST.has(name)));
  // Bun 1.2 leaves this one out of the Request.
  options.redirect = init.redirect ?? request.redirect;

  const length = isStream(given) ? lengthOf(given) : undefined;
  if (bun && length !== undefined && !request.headers.has('content-length')) {
    request.headers.set('content-length', String(length));
  }
  let sent = request;
  let stream: Bytes | null | undefined;
  let told = false;
  if (isPlain(given)) body.known(plainBody(given));
  else if (!seeBody(request, body, given)) {
    if (tellsWhatItSends) told = true;
    else stream = request.body;
  }
  if (stream) {
    const copied: Options = { body: watched(stream, body), duplex: 'half' };
    if (bun || length === undefined) Object.assign(options, copied);
    else {
      sent = new Own(request, copied);
      heldBody(sent)!.length = length;
    }
  }
  return {
    request,
    body,
    get stream() {
      return told ? request.body : stream;
    },
    lent: isStream(given),
    told,
    packed: (init as { decompress?: boolean }).decompress === false, // an option of Bun's
    send: () => original.call(globalThis, sent, options),
  };
}

/** The same options with another body. A Request can stand in for them: a spread copies nothing of that. */
function withBody(init: Options, body: Bytes): Options {
  const options: Record<string, unknown> = {};
  for (const name in init) options[name] = init[name as keyof Options];
  return { ...options, body };
}

/**
 * A call for a fetch that isn't the one the app was started with, such as one
 * that a preload of the app wraps around it. That one gets the arguments as
 * they are, and what is made of them here serves the record only. On Bun and
 * Deno that goes without the body when only a stream tells what it is.
 * Undefined when the arguments make no sense.
 */
export function describe(original: Fetch, input: RequestInfo | URL, init: Options | undefined): Outgoing | undefined {
  try {
    const from = (input ?? {}) as Partial<Request>;
    const given: unknown = init?.body;
    const url = String(from.url ?? input);
    const options = {
      method: init?.method ?? from.method ?? 'GET',
      headers: init?.headers ?? from.headers,
      signal: init?.signal ?? from.signal,
      body: isStream(given) ? undefined : given,
    } as RequestInit & { method: string; signal?: AbortSignal };
    const Own = ownRequest();
    const { method, headers, signal } = options;
    const request: Described & { body?: Bytes | null } = Own
      ? new Own(url, options)
      : { url: new URL(url).href, method: method.toUpperCase(), headers: new Headers(headers), signal };
    const body = new SentBody();
    let stream: Bytes | null | undefined;
    let args: Parameters<Fetch> = [input, init];

    if (isPlain(given)) body.known(plainBody(given));
    else if (isStream(given)) {
      // One in use already is for fetch to turn down.
      if (!bun && !deno && 'getReader' in given && !(given as Bytes).locked) {
        stream = given as Bytes;
        args = [input, withBody(init as Options, watched(stream, body))];
      }
    } else if (given != null) {
      if (request.body) void readUpToLimit(request.body, body).catch(() => {});
    } else if (bun || deno) {
      if (Own && input instanceof Own) seeBody(input, body);
      else body.end();
    } else if (from.body) {
      if ('pipeThrough' in from.body) tap((stream = from.body), body);
    } else body.end();
    return { request, body, stream, lent: isStream(given), send: () => original.apply(globalThis, args) };
  } catch {
    return undefined;
  }
}

/** A call fetch turns down before sending anything: a relative url, a bad header, … */
function recordRefused(input: unknown, init: Options | undefined, err: unknown, site: () => CodeLine[] | undefined): void {
  try {
    const from = (input ?? {}) as Partial<Request>;
    const given = String(from.url ?? input);
    const url = withoutCredentials(given);
    const method = String(init?.method ?? from.method ?? 'GET').toUpperCase();
    const [outer] = callsAbove(given);
    const stack = (outer?.stack ?? site)();
    const event = { id: nextId(), ts: now(), pid: process.pid, source: 'fetch' as const, method, url, stack };
    emit({ ...event, phase: 'error', parentId: currentParent(), durationMs: 0, error: errorText(err) });
  } catch {
    /* never break the host app */
  }
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

/** The body of a response. */
class ReceivedBody extends SeenBody implements Receiver {
  private readonly timeline: ChunkTimeline;
  connected = false;
  failure: unknown;

  constructor(start: number) {
    super();
    this.timeline = new ChunkTimeline(start);
  }

  fail = (err: unknown): void => {
    this.failure ??= err;
  };

  add = (chunk: unknown): void => {
    this.timeline.add(chunkSize(chunk));
    this.collector.push(chunk);
  };

  /** The event's fields for what has come. `encoding`: how it is compressed. */
  fields(encoding: string, contentType: string | undefined): Partial<CapturedEvent> {
    return { resRaw: this.collector.raw(encoding, contentType), ...this.timeline.fields() };
  }
}

/**
 * Our requests by the body of their response. The signal of one follows the
 * app's only as long as something holds the request, and the app can abort for
 * as long as it hasn't read the body.
 */
const requests = new WeakMap<Bytes, Described>();

/**
 * Call `onEnd` once the app has read `body` or let go of it, or with what it
 * failed. The body stays as it is, and doesn't show it. False when this Node
 * has no way to tell, which are those before 18.14.
 */
function watch(body: Bytes, onEnd: (err: unknown) => void): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    (require('stream') as typeof import('stream')).finished(body as unknown as NodeJS.ReadableStream, onEnd);
    return true;
  } catch {
    return false;
  }
}

/** What a Response says about itself but can't be constructed with. */
type Identity = Pick<Response, 'type' | 'url' | 'redirected' | 'status' | 'ok' | 'statusText' | 'headers'>;

function identify(response: Response, as: Partial<Identity>): Response {
  const { headers: goingOut } = response;
  for (const [key, value] of Object.entries(as)) Object.defineProperty(response, key, { value, configurable: true });
  const { clone } = response;
  const { type, headers } = as;
  if (bun && headers) {
    keepInStep(headers, goingOut);
    typeBlob(response, headers);
  }
  // Those of a response that was sent can't be changed, but on Bun. A clone of any other one has its own.
  const own = () => ((bun || type === 'default') && headers ? { headers: new (headers.constructor as typeof Headers)(headers) } : {});
  Object.defineProperty(response, 'clone', {
    value: () => identify(clone.call(response), { ...as, ...own() }),
    configurable: true,
    writable: true,
  });
  return response;
}

/**
 * Have what the app changes in the headers it sees changed in the others too.
 * Those are the ones a server of Bun's sends when it is given the response.
 */
function keepInStep(seen: Headers, goingOut: Headers): void {
  for (const name of ['append', 'delete', 'set'] as const) {
    const change = seen[name] as (...args: string[]) => void;
    const value = (...args: string[]) => {
      change.apply(seen, args);
      (goingOut[name] as typeof change)(...args);
    };
    Object.defineProperty(seen, name, { value, configurable: true, writable: true });
  }
}

/** Whether the body of a response came packed, and was unpacked on the way here. */
function isUnpacked(response: Response, keptPacked: boolean): boolean {
  if (bun) return !keptPacked && /^(?:x-)?(?:gzip|br|deflate|zstd)$/i.test(response.headers.get('content-encoding') ?? '');
  const key = Object.getOwnPropertySymbols(response).find((symbol) => symbol.description === 'response');
  return key !== undefined && (response as unknown as Record<symbol, { bodyDecoded?: boolean }>)[key]?.bodyDecoded === true;
}

/**
 * The headers for a copy of a response. A server of Bun's or Deno's sends
 * those when the app gives it the response to pass on. For a body that was
 * unpacked they leave out the encoding and the length, which the app can see.
 */
function headersOfCopy(response: Response, keptPacked: boolean): Headers {
  if ((!bun && !deno) || !isUnpacked(response, keptPacked)) return response.headers;
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return headers;
}

type Finish = (last: { phase: 'end' | 'error' } & Partial<NetbridgeEvent>) => void;

/** What a response body passing through reports to. */
export interface Watcher {
  /** A request's signal follows the app's only as long as something holds the request. */
  request: Described;
  packed?: boolean;
  onData(chunk: Uint8Array): void;
  finish: Finish;
}

function isByteStream(stream: Bytes): boolean {
  try {
    stream.getReader({ mode: 'byob' }).releaseLock();
    return true;
  } catch {
    return false;
  }
}

/**
 * Bodies the app let go of without reading them: give up the connection, as
 * undici does for the ones of its own.
 */
const abandoned = new FinalizationRegistry<() => Promise<void> | undefined>((letGo) => {
  letGo()?.catch(() => {});
});

/**
 * The response for the app: the same one, with a body that is copied as it
 * passes through. A clone() would be simpler, but it reads on after the app
 * stopped: a model would go on generating, a download would go on loading.
 */
export function passThrough(response: Response, source: Bytes | null, watcher: Watcher): Response {
  if (!source || typeof source.getReader !== 'function') {
    watcher.finish({ phase: 'end' });
    return response;
  }
  const { signal } = watcher.request;
  const bytes = isByteStream(source);
  const reader = source.getReader();
  /** Until the app has all of the body, or won't get it. */
  let open: Watcher | undefined = watcher;
  /** All of it has arrived. */
  let whole = false;
  let size = 0;
  let reading = false;
  // What is made here must not hold on to the body: the connection holds on to
  // `reader`, and would keep a body alive that the app has long forgotten.
  let body: WeakRef<Bytes>;
  let app: WeakRef<Controller>;
  /** Unless the app is waiting for it, when it may have no other hold. */
  let wanted: Controller | undefined;

  const end = () => {
    signal?.removeEventListener('abort', onAbort);
    open = undefined;
  };
  const fail = (err: unknown) => {
    if (!open) return;
    open.finish({ phase: 'error', error: errorText(err) });
    end();
    (wanted ?? app.deref())?.error(err);
  };
  const onAbort = () => {
    fail(signal?.reason);
    // Deno only fails the body, and keeps the connection for whoever reads that.
    if (deno) reader.cancel(signal?.reason).catch(() => {});
  };
  const letGo = (reason?: unknown) => {
    if (!open) return undefined;
    open.finish({ phase: 'end', cancelled: true });
    end();
    return reader.cancel(reason);
  };
  const read = async () => {
    reading = true;
    const piece = await reader.read().catch(() => undefined); // see reader.closed below
    reading = false;
    const controller = wanted ?? app.deref();
    wanted = undefined;
    if (!open || !piece) return;
    if (piece.done) {
      whole = true;
      open.finish({ phase: 'end' });
      if (controller) pull(controller);
      return;
    }
    const { value } = piece;
    size += value.byteLength;
    open.onData(value);
    // Handing the bytes over empties `value`. In development React goes through
    // what a page has waited for, and over emptied bytes it never ends the page.
    (piece as { value?: Uint8Array }).value = undefined;
    controller?.enqueue(value as Uint8Array<ArrayBuffer>);
  };
  const pull = (controller: Controller) => {
    if (!whole) {
      if (body.deref()?.locked) wanted = controller;
      if (!reading) void read();
    } else if (open && controller.desiredSize === READ_AHEAD) {
      // Closed when the app has read all of it, not before: it can still abort.
      end();
      controller.close();
      (controller as ReadableByteStreamController).byobRequest?.respond(0);
    }
  };

  const passed = new (streams().ReadableStream)(
    {
      type: bytes ? 'bytes' : undefined,
      start(controller: Controller) {
        app = new WeakRef(controller);
      },
      pull,
      cancel: letGo,
    } as UnderlyingDefaultSource<Uint8Array>,
    bytes ? { highWaterMark: READ_AHEAD } : readAhead
  );
  body = new WeakRef(passed);
  // An abort or a lost connection fails the body at once, not after what was
  // read ahead of the app.
  reader.closed.catch(fail);
  signal?.addEventListener('abort', onAbort, { once: true });

  const { type, url, redirected, status, ok, statusText, headers } = response;
  let copy: Response;
  try {
    const goingOut = headersOfCopy(response, watcher.packed === true);
    if (sendsLengthOfWhole) lengths.set(passed, () => (whole ? size : undefined));
    const length = deno && goingOut.get('content-length');
    if (length) lengths.set(passed, () => Number(length));
    // The constructor refuses statuses past 599, which servers do send.
    copy = new (response.constructor as typeof Response)(passed, { status: status > 599 ? 200 : status, headers: goingOut });
  } catch (err) {
    end();
    reader.releaseLock();
    throw err;
  }
  abandoned.register(passed, letGo);
  return identify(copy, { type, url, redirected, status, ok, statusText, headers });
}

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Statuses whose responses carry no body (the Response constructor refuses one).
const NULL_BODY = new Set([204, 205, 304]);

function mockResponse(res: MockResponse, url: string): Response {
  const { bytes, headers } = mockedBody(res);
  // Node declares a content-type for text that has none.
  const body = headers['content-type'] || res.bodyEncoding === 'base64' ? bytes : res.body;
  const list = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((v): [string, string] => [name, v]));
  return identify(new Response(NULL_BODY.has(res.status) ? null : body, { status: res.status, headers: list }), { url, type: 'basic' });
}

/** The error undici throws for a refused connection, for a `fail` rule. */
function mockFailure(rule: MockRule): Error {
  const cause = Object.assign(new Error(rule.fail), { code: 'ECONNREFUSED' });
  return new TypeError('fetch failed', { cause });
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cancelLater(timer);
      reject(signal?.reason);
    };
    const timer = later(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Answer a call by its rule; one that only delays goes out afterwards. */
async function applyRule(rule: MockRule, call: Outgoing, send: () => Promise<Response>): Promise<Response> {
  const { signal, url } = call.request;
  signal?.throwIfAborted();
  // A refused connection leaves a stream of the app's as it is.
  if (call.stream && !call.body.complete && (rule.fail ? !call.lent : rule.response)) take(call.stream, call.body, signal);
  if (rule.delayMs) await sleep(rule.delayMs, signal);
  if (rule.fail) throw mockFailure(rule);
  return rule.response ? mockResponse(rule.response, url) : send();
}

// ---------------------------------------------------------------------------

/** Time to read the rest of a request body once its call is over. */
const STOP_READING_MS = 100;

const withoutHash = (url: string) => url.replace(/#.*/, '');

/** Send a call and record it; resolves to the response for the app. */
function sendAndRecord(call: Outgoing, stack: () => CodeLine[] | undefined): Promise<Response> {
  const { url, method } = call.request;
  const rule = mockFor(method, url);
  const parentId = currentParent();
  const start = now();
  const received = new ReceivedBody(start);
  const marked: FetchCall = { hops: [], sent: call.told ? call.body : undefined, received: call.direct ? received : undefined };
  const send = () => runInFetch(marked, call.send);
  const answer = rule ? applyRule(rule, call, send) : send();
  const facts = { parentId, mocked: rule?.id, mockAction: rule && mockAction(rule), stack: stack() };
  return record(call, answer, start, facts, marked.hops, received);
}

/** The same for one that has to wait for the mock rules first, or that Next.js waits for. */
async function sendInTurn(call: Outgoing, stack: () => CodeLine[] | undefined, rules: Promise<void> | undefined, outer: CallAbove[]): Promise<Response> {
  let error: unknown;
  try {
    if (rules) await rules;
    return await sendAndRecord(call, stack);
  } catch (err) {
    error = err;
    throw err;
  } finally {
    cameBack(outer, true, error);
  }
}

/**
 * Most calls get here with nothing to wait for. Then the app has the promise of
 * record(): one more around it costs it as much as a good part of all this.
 */
function capture(call: Outgoing): Promise<Response> {
  const outer = callsAbove(call.request.url);
  const stack = outer[0]?.stack ?? callSite();
  const rules = mocksReady();
  return rules || outer.length > 0 ? sendInTurn(call, stack, rules, outer) : sendAndRecord(call, stack);
}

/**
 * Record a call that is on its way. `facts` are what is known of it besides
 * the request, `hops` the requests undici makes for it. Resolves to the
 * response for the app.
 */
export async function record(
  { request, body: sent, packed }: Pick<Outgoing, 'request' | 'body' | 'packed'>,
  answer: Promise<Response>,
  start: number,
  facts: Partial<NetbridgeEvent>,
  hops: Hop[] = [],
  received = new ReceivedBody(start)
): Promise<Response> {
  const { url, method } = request;
  const headers = headersToObject(request.headers);
  const sentType = headers['content-type'] ?? '';
  const { source = 'fetch', ...known } = facts;
  const base = { id: nextId(), pid: process.pid, source, method, url };

  const emitStart = (body: object) =>
    emit({
      ...base,
      phase: 'start',
      ts: start,
      ...known,
      reqHeaders: sanitizeHeaders(headers),
      reqTokens: tokensInHeaders(headers),
      ...body,
    });
  // A body that is read on its way out follows when it is all there, or else
  // with the last event.
  let bodySent = sent.complete;
  emitStart(bodySent ? { reqRaw: sent.raw(sentType) } : {});
  sent.onComplete = () => {
    bodySent = true;
    // A call that ended meanwhile was recorded with a part of it, as cut.
    emitStart({ reqRaw: sent.raw(sentType), reqBodyTruncated: false });
  };

  // Until the body is done: the time to the headers alone would make a slow
  // download look fast.
  const times = () => {
    const ts = now();
    return { ts, durationMs: ts - start };
  };
  let settled = false;
  let answered: Partial<NetbridgeEvent> = {};
  /** How the body in `received` is compressed. */
  let encoding = '';
  let cancelAnnounce: (() => void) | undefined;
  const finish: Finish = (last) => {
    if (settled) return;
    settled = true;
    forget();
    cancelAnnounce?.();
    // Nobody else may be reading the app's stream anymore. But a call that a
    // mock rule answers is over before a copy of its body has been read.
    if (!sent.complete) later(sent.stop, STOP_READING_MS).unref?.();
    emit({
      ...base,
      ...times(),
      ...(!bodySent && { reqRaw: sent.raw(sentType) }),
      ...answered,
      ...(answered.status !== undefined && received.fields(encoding, answered.resHeaders?.['content-type'])),
      ...last,
    });
  };
  const forget = atExit(() => finish(processEnded(answered) as Parameters<Finish>[0]));

  /** Leave the response to the app as it is, with the body recorded as undici receives it. */
  const follow = (body: Bytes | null, packedAs: string): boolean => {
    if (!body) return false;
    const onEnd = (failure: unknown) => {
      const { aborted, reason } = request.signal ?? {};
      // Node 18 and 21 close a body that nobody was reading when the app aborts, as if the app had let go of it.
      const err = failure ?? (aborted && received.failure === reason ? reason : undefined);
      if (!received.complete) finish(err ? { phase: 'error', error: errorText(err) } : { phase: 'end', cancelled: true });
      // All of it was there, but it couldn't be unpacked.
      else if (err && !aborted) emit({ ...base, ...times(), phase: 'error', error: errorText(err) });
    };
    if (received.complete && !packedAs) requests.set(body, request);
    else if (!watch(body, onEnd)) return false;
    encoding = packedAs;
    if (received.complete) finish({ phase: 'end' });
    else received.onComplete = () => finish({ phase: 'end' });
    return true;
  };

  let response: Response;
  try {
    response = await answer;
  } catch (err) {
    finish({ phase: 'error', error: errorText(err) });
    throw err;
  }
  try {
    // What undici reported while the call ran, if it adds up: with a limited
    // number of connections it can report one call in the context of another.
    const redirected =
      response.redirected &&
      hops.length > 1 &&
      hops[0].url === withoutHash(url) &&
      hops[hops.length - 1].url === withoutHash(response.url);
    answered = {
      status: response.status,
      statusText: response.statusText,
      hops: redirected ? hops : undefined,
      resHeaders: sanitizeHeaders(headersToObject(response.headers)),
      ttfbMs: now() - start,
    };
    const isOnly = hops.length === 1 && hops[0].status === response.status && hops[0].url === withoutHash(url);
    let passed = response;
    // The last of these: Bun makes a stream of a body that is asked for, which it then sends without a length.
    if (!received.connected || !isOnly || !follow(response.body, response.headers.get('content-encoding') ?? '')) {
      received = new ReceivedBody(start);
      const watcher: Watcher = { request, packed, onData: received.add, finish };
      passed = (bun && asItCame(response, watcher, passThrough)) ?? passThrough(response, response.body, watcher);
    }
    if (!settled) cancelAnnounce = announceSlowBody({ ...base, phase: 'response', ts: start, ...answered });
    return passed;
  } catch {
    finish({ phase: 'end' });
    return response;
  }
}

/** Whether this is the fetch that Node, Bun or Deno came with, and not what a preload of the app has made of it. */
function isBuiltIn(found: Fetch): boolean {
  const code = Function.prototype.toString.call(found);
  if (bun) return code.includes('[native code]');
  if (deno) return /lazyFetch\(\)|builtinTracer\(\)/.test(code);
  // The first thing it does is to load undici from inside of Node.
  return /lazyUndici\(\)|internal\/deps\/undici/.test(code);
}

export function patchFetch(): void {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return;
  const builtIn = isBuiltIn(original);

  const make = (input: RequestInfo | URL, init?: Options): Promise<Response> => {
    const Own = builtIn ? ownRequest() : undefined;
    let call: Outgoing | undefined;
    try {
      if (Own) call = (bun || deno ? prepareElsewhere : prepare)(original, Own, input, init);
    } catch (err) {
      // The fetch of Bun and of Deno may see that differently.
      if (!bun && !deno) {
        recordRefused(input, init, err, callSite());
        throw err;
      }
    }
    call ??= describe(original, input, init);
    if (!call) {
      const site = callSite();
      const answer = original.call(globalThis, input, init);
      answer.catch((err) => recordRefused(input, init, err, site));
      return answer;
    }
    const { url } = call.request;
    return /^https?:/.test(url) && !isOwnTraffic(url) ? capture(call) : call.send();
  };
  const wrapped = function netbridgeFetch(input: RequestInfo | URL, init?: Options): Promise<Response> {
    try {
      return make(input, init);
    } catch (err) {
      return Promise.reject(err); // as fetch does, whatever is wrong
    }
  };

  Object.defineProperty(wrapped, 'name', { value: 'fetch' });
  // Bun has a function of its own on it.
  const { preconnect } = original as { preconnect?: unknown };
  if (preconnect) Object.assign(wrapped, { preconnect });
  globalThis.fetch = wrapped as Fetch;
}
