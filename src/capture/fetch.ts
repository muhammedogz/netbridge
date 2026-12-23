/**
 * Wraps globalThis.fetch to capture request/response metadata AND bodies.
 *
 * Why wrap fetch instead of undici diagnostics_channel? The dc channels expose
 * headers but not response bodies. Here the body passes through on its way to
 * the app, already decompressed, for every fetch-based client (native fetch,
 * ky, ...).
 *
 * Load order matters and works in our favor: the preload runs before the app
 * (and before Next.js patches fetch for caching), so Next wraps OUR wrapper —
 * every real outbound call still flows through us.
 */
import { mockedBody } from '../charset';
import { mockAction, processEnded, tokensInHeaders } from '../protocol';
import type { CodeLine, Hop, MockResponse, MockRule, NetbridgeEvent } from '../protocol';
import { bun, deno } from '../runtime';
import { asItCame, bunRequest, copyOf, isStreaming, restOf, sendsLengthOfWhole, tellsWhatItSends, typeBlob } from './bunfetch';
import { callSite } from './callsite';
import { cancelLater, later, now } from './clock';
import { type FetchCall, callsAbove, cameBack, currentParent, currentRequest, outsideFetch, runInFetch } from './context';
import { mockFor, mocksReady } from './mocks';
import {
  BodyCollector,
  ChunkTimeline,
  announceSlowBody,
  asRequestBody,
  asResponseBody,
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

/** Node's web streams, whatever the app has put in their place, loaded with the first body that needs them. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const streams = () => require('stream/web') as Pick<typeof globalThis, 'ReadableStream' | 'TransformStream' | 'WritableStream'>;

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

/** The body of a request, as far as it has been seen. */
class SentBody {
  private readonly collector = new BodyCollector();
  /** That is all there is. */
  complete = false;
  /** Called when `complete` turns true. */
  onComplete: () => void = () => {};
  /** Stop reading a copy that was made for the record. */
  stop: () => void = () => {};

  add = (chunk: unknown): void => this.collector.push(chunk);

  end = (): void => {
    this.complete = true;
    this.onComplete();
  };

  known(body: ReturnType<typeof plainBody>): void {
    this.add(body);
    this.end();
  }

  /** More than the record keeps has been seen. */
  get cut(): boolean {
    return this.collector.truncated;
  }

  /** What has been seen, as event fields. */
  read(contentType: string) {
    const seen = this.collector.read('', contentType);
    if (this.complete || seen.body === undefined) return asRequestBody(seen);
    // Only a part, which doesn't tell how long the body is.
    return asRequestBody({ body: seen.body, encoding: seen.encoding, truncated: true });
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

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  // Only set-cookie comes more than once; the others are joined already.
  headers.forEach((value, key) => {
    out[key] = key in out ? `${out[key]}, ${value}` : value;
  });
  return out;
}

/** What the record needs to know of a Request. */
type Described = Pick<Request, 'url' | 'method' | 'headers'> & { signal?: AbortSignal };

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
 * A call for Node's fetch. It has read its arguments by the time it returns,
 * and apps go on to reuse them. So this makes the Request that fetch would
 * make, now, and both records and sends that one. Throws like fetch does.
 */
function prepare(original: Fetch, Own: typeof Request, input: RequestInfo | URL, init: Options | undefined): Outgoing {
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
  else if (isPlain(given)) body.known(plainBody(given));
  else if (isStream(given)) {
    options.body = watched(stream, body);
    options.duplex = 'half';
  } else tap(stream, body);
  return {
    request,
    body,
    stream,
    lent: isStream(given),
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
async function capture(call: Outgoing): Promise<Response> {
  const { url, method } = call.request;
  const outer = callsAbove(url);
  const stack = outer[0]?.stack ?? callSite();
  let error: unknown;
  try {
    // Only the first calls of a process wait here, for the mock rules.
    const sync = mocksReady();
    if (sync) await sync;

    const rule = mockFor(method, url);
    const parentId = currentParent();
    const marked: FetchCall = { hops: [], sent: call.told ? call.body : undefined };
    const send = () => runInFetch(marked, call.send);
    const start = now();
    const answer = rule ? applyRule(rule, call, send) : send();
    const facts = { parentId, mocked: rule?.id, mockAction: rule && mockAction(rule), stack: stack() };
    return await record(call, answer, start, facts, marked.hops);
  } catch (err) {
    error = err;
    throw err;
  } finally {
    cameBack(outer, true, error);
  }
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
  hops: Hop[]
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
  emitStart(bodySent ? sent.read(sentType) : {});
  sent.onComplete = () => {
    bodySent = true;
    // A call that ended meanwhile was recorded with a part of it, as cut.
    const body = sent.read(sentType);
    emitStart({ ...body, reqBodyTruncated: body.reqBodyTruncated ?? false });
  };

  let settled = false;
  let answered: Partial<NetbridgeEvent> = {};
  const timeline = new ChunkTimeline(start);
  const received = new BodyCollector();
  let cancelAnnounce: (() => void) | undefined;
  const finish: Finish = (last) => {
    if (settled) return;
    settled = true;
    forget();
    cancelAnnounce?.();
    // Nobody else may be reading the app's stream anymore. But a call that a
    // mock rule answers is over before a copy of its body has been read.
    if (!sent.complete) later(sent.stop, STOP_READING_MS).unref?.();
    const ts = now();
    emit({
      ...base,
      ts,
      // Until the body is done: the time to the headers alone would make a
      // slow download look fast.
      durationMs: ts - start,
      ...(bodySent ? {} : sent.read(sentType)),
      ...answered,
      ...asResponseBody(received.read('', answered.resHeaders?.['content-type'])),
      ...timeline.fields(),
      ...last,
    });
  };
  const forget = atExit(() => finish(processEnded(answered) as Parameters<Finish>[0]));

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
    const onData = (chunk: Uint8Array) => {
      timeline.add(chunkSize(chunk));
      received.push(chunk);
    };
    const watcher: Watcher = { request, packed, onData, finish };
    const passed = (bun && asItCame(response, watcher, passThrough)) ?? passThrough(response, response.body, watcher);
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

  const wrapped = async function netbridgeFetch(input: RequestInfo | URL, init?: Options): Promise<Response> {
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

  Object.defineProperty(wrapped, 'name', { value: 'fetch' });
  // Bun has a function of its own on it.
  const { preconnect } = original as { preconnect?: unknown };
  if (preconnect) Object.assign(wrapped, { preconnect });
  globalThis.fetch = wrapped as Fetch;
}
