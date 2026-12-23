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
import type { Hop, MockResponse, MockRule, NetbridgeEvent } from '../protocol';
import { callSite } from './callsite';
import { cancelLater, later, now } from './clock';
import { type FetchCall, callsAbove, cameBack, currentParent, outsideFetch, runInFetch } from './context';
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
  while (!body.cut) {
    const { done, value } = await reader.read();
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
  stream?: Bytes | null;
  /** That stream is the app's own. */
  lent: boolean;
  send(): Promise<Response>;
}

let nodeRequest: typeof Request | undefined;

/**
 * Node's own Request, the only one its fetch takes; undefined when a preload
 * of the app left another in its place. Looked up with the first call, not at
 * the start of every process: it loads all of undici, which takes tens of ms.
 */
function ownRequest(): typeof Request | undefined {
  if (nodeRequest) return nodeRequest;
  const found = globalThis.Request as (new () => Request) & typeof Request;
  const { stackTraceLimit } = Error;
  try {
    Error.stackTraceLimit = 10;
    new found(); // without a url it throws, which shows where it comes from
  } catch (err) {
    if (String((err as Error)?.stack).includes('node:internal/deps/undici')) nodeRequest = found;
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
  return nodeRequest;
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

/**
 * A call for a fetch that isn't Node's own, such as one that a preload of the
 * app wraps around it. That one gets the arguments as they are, and what is
 * made of them here serves the record only. Undefined when they make no sense.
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
      if ('getReader' in given) {
        stream = given as Bytes;
        args = [input, { ...init, body: watched(stream, body) }];
      }
    } else if (given != null) {
      if (request.body) void readUpToLimit(request.body, body).catch(() => {});
    } else if (from.body) {
      if ('pipeThrough' in from.body) tap((stream = from.body), body);
    } else body.end();
    return { request, body, stream, lent: isStream(given), send: () => original.apply(globalThis, args) };
  } catch {
    return undefined;
  }
}

/** A call fetch turns down before sending anything: a relative url, a bad header, … */
function recordRefused(input: unknown, init: Options | undefined, err: unknown): void {
  try {
    const from = (input ?? {}) as Partial<Request>;
    const given = String(from.url ?? input);
    const url = withoutCredentials(given);
    const method = String(init?.method ?? from.method ?? 'GET').toUpperCase();
    const [outer] = callsAbove(given);
    const stack = (outer?.stack ?? callSite())();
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
  for (const [key, value] of Object.entries(as)) Object.defineProperty(response, key, { value, configurable: true });
  const { clone } = response;
  const { type, headers } = as;
  // Those of a response that was sent can't be changed. A clone of any other one has its own.
  const own = () => (type === 'default' && headers ? { headers: new (headers.constructor as typeof Headers)(headers) } : {});
  Object.defineProperty(response, 'clone', {
    value: () => identify(clone.call(response), { ...as, ...own() }),
    configurable: true,
    writable: true,
  });
  return response;
}

type Finish = (last: { phase: 'end' | 'error' } & Partial<NetbridgeEvent>) => void;

/** What a response body passing through reports to. */
interface Watcher {
  /** A request's signal follows the app's only as long as something holds the request. */
  request: Described;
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
function passThrough(response: Response, source: Bytes, watcher: Watcher): Response {
  const { signal } = watcher.request;
  const bytes = isByteStream(source);
  const reader = source.getReader();
  /** Until the app has all of the body, or won't get it. */
  let open: Watcher | undefined = watcher;
  /** All of it has arrived. */
  let whole = false;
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
  const onAbort = () => fail(signal?.reason);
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
    // The constructor refuses statuses past 599, which servers do send.
    copy = new (response.constructor as typeof Response)(passed, { status: status > 599 ? 200 : status, headers });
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

const withoutHash = (url: string) => url.replace(/#.*/, '');

/** Send a call and record it; resolves to the response for the app. */
async function capture(call: Outgoing): Promise<Response> {
  const { url, method } = call.request;
  const outer = callsAbove(url);
  const stack = outer[0]?.stack ?? callSite();
  let recorded = false;
  try {
    // Only the first calls of a process wait here, for the mock rules.
    const sync = mocksReady();
    if (sync) await sync;

    const rule = mockFor(method, url);
    const parentId = currentParent();
    const marked: FetchCall = { hops: [] };
    const send = () => runInFetch(marked, call.send);
    const start = now();
    const answer = rule ? applyRule(rule, call, send) : send();
    const facts = { parentId, mocked: rule?.id, mockAction: rule && mockAction(rule), stack: stack() };
    const response = await record(call, answer, start, facts, marked.hops);
    recorded = true;
    return response;
  } finally {
    cameBack(outer, recorded);
  }
}

/**
 * Record a call that is on its way. `facts` are what is known of it besides
 * the request, `hops` the requests undici makes for it. Resolves to the
 * response for the app.
 */
export async function record(
  { request, body: sent }: Pick<Outgoing, 'request' | 'body'>,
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
    const { body } = response;
    if (!body || typeof body.getReader !== 'function') {
      finish({ phase: 'end' });
      return response;
    }
    const onData = (chunk: Uint8Array) => {
      timeline.add(chunkSize(chunk));
      received.push(chunk);
    };
    const passed = passThrough(response, body, { request, onData, finish });
    cancelAnnounce = announceSlowBody({ ...base, phase: 'response', ts: start, ...answered });
    return passed;
  } catch {
    finish({ phase: 'end' });
    return response;
  }
}

/** Whether this is the fetch Node came with, and not what a preload of the app has made of it. */
function isNodes(found: Fetch): boolean {
  // The first thing it does is to load undici from inside of Node.
  return /lazyUndici\(\)|internal\/deps\/undici/.test(Function.prototype.toString.call(found));
}

export function patchFetch(): void {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return;
  const native = isNodes(original);

  const wrapped = async function netbridgeFetch(input: RequestInfo | URL, init?: Options): Promise<Response> {
    const Own = native ? ownRequest() : undefined;
    let call: Outgoing | undefined;
    if (Own) {
      try {
        call = prepare(original, Own, input, init);
      } catch (err) {
        recordRefused(input, init, err);
        throw err;
      }
    } else call = describe(original, input, init);
    if (!call) return original.call(globalThis, input, init);
    const { url } = call.request;
    return /^https?:/.test(url) && !isOwnTraffic(url) ? capture(call) : call.send();
  };

  Object.defineProperty(wrapped, 'name', { value: 'fetch' });
  globalThis.fetch = wrapped as Fetch;
}
