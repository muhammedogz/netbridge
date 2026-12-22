/**
 * Wraps http.request / https.request (and .get variants) to capture traffic
 * from clients built on Node's classic HTTP stack: axios, got, superagent...
 *
 * Body capture strategy:
 * - request body: wrap req.write / req.end and collect chunks
 * - response body: patch res.push, which Node's parser feeds the body through,
 *   WITHOUT changing the stream's flowing/paused state
 * - compressed responses are decompressed best-effort before transport, so
 *   the UI shows real JSON instead of gzip bytes (the thing Node's native
 *   network inspection gets wrong)
 *
 * Nothing here adds a listener to the app's objects: an 'error' listener of
 * ours would keep an unhandled error from crashing the app, as it should.
 * What happens to a call is read from the events passing through emit().
 */
import type * as httpType from 'http';
import { urlToHttpOptions } from 'url';
import { mockAction, processEnded, tokensInHeaders } from '../protocol';
import type { MockRule, NetbridgeEvent } from '../protocol';
import { callSite } from './callsite';
import { cancelLater, later, now, soon } from './clock';
import { currentParent } from './context';
import { mockFor } from './mocks';
import {
  BodyCollector,
  ChunkTimeline,
  announceSlowBody,
  asRequestBody,
  asResponseBody,
  chunkSize,
  config,
  emit,
  errorText,
  headerBlock,
  isOwnTraffic,
  nextId,
  ownAgent,
  pristineHttpRequest,
  sanitizeHeaders,
  withoutCredentials,
} from './shared';
import { atExit } from './transport';

type RequestFn = typeof httpType.request;
type Options = Record<string, any>;

/** A WHATWG URL, by the test Node uses: url.parse() results have an `auth`. */
function isUrl(value: any): value is URL {
  return Boolean(value?.href && value.protocol && value.auth === undefined && value.path === undefined);
}

/** The options a call ends up with, merged the way Node does: those next to a url win over it. */
function mergeOptions([first, second]: unknown[]): Options {
  if (typeof first !== 'string' && !isUrl(first)) return first && typeof first === 'object' ? first : {};
  const fromUrl = urlToHttpOptions(typeof first === 'string' ? new URL(first) : first);
  return { ...fromUrl, ...(second && typeof second === 'object' ? second : {}) };
}

/** Url and method of an http(s).request / .get call. Throws on a url Node refuses too. */
export function buildUrl(protocol: string, args: unknown[]): { url: string; method: string } {
  const options = mergeOptions(args);
  const method = String(options.method || 'GET').toUpperCase();
  const path = String(options.path || '/');
  // Through a forward proxy the path is the whole url, and the host the proxy.
  if (/^https?:\/\//i.test(path)) return { url: withoutCredentials(path), method };
  const proto = options.protocol ? String(options.protocol).replace(':', '') : protocol;
  // Unix socket (Docker API and friends): the "http://unix:<socket>:<path>"
  // convention, instead of pretending the call went to localhost.
  if (options.socketPath) return { url: `${proto}://unix:${options.socketPath}:${path}`, method };
  let host = String(options.hostname || options.host || 'localhost');
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`; // IPv6 literal
  const defaultPort = proto === 'https' ? 443 : 80;
  const port = options.port && Number(options.port) !== defaultPort ? `:${options.port}` : '';
  return { url: `${proto}://${host}${port}${path}`, method };
}

/** A request whose body takes longer than this to write shows up without it first. */
const SLOW_UPLOAD_MS = 100;

/** The error Node reports for a request destroyed before its response. */
const hangUp = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

function instrument(req: httpType.ClientRequest, url: string, method: string, rule?: MockRule): void {
  const start = now();
  const parentId = currentParent();
  const stack = callSite();
  const base = { id: nextId(), pid: process.pid, source: 'http' as const, method, url };

  // --- request ---

  const sent = new BodyCollector();
  let started = false;
  const emitStart = () => {
    started = true;
    cancelLater(slowUpload);
    const headers = requestHeaders(req);
    emit({
      ...base,
      phase: 'start',
      ts: start,
      parentId,
      mocked: rule?.id,
      mockAction: rule && mockAction(rule),
      stack: stack(),
      reqHeaders: sanitizeHeaders(headers),
      reqTokens: tokensInHeaders(headers),
      ...asRequestBody(sent.read('', String(headers['content-type'] ?? ''))),
    });
  };
  const slowUpload = later(emitStart, SLOW_UPLOAD_MS);
  slowUpload.unref?.();

  // Collect request body chunks.
  const origWrite = req.write.bind(req);
  const origEnd = req.end.bind(req);
  // write(chunk[, encoding][, callback]) / end([chunk[, encoding]][, callback]):
  // the encoding is only meaningful for string chunks, and is the first rest arg
  // when it is a string (a function there is the callback).
  req.write = function (chunk: any, ...rest: any[]) {
    sent.push(chunk, typeof rest[0] === 'string' ? rest[0] : undefined);
    return origWrite(chunk, ...rest);
  } as typeof req.write;
  let ended = false;
  req.end = function (chunk?: any, ...rest: any[]) {
    if (!ended) sent.push(chunk, typeof rest[0] === 'string' ? rest[0] : undefined);
    const result = origEnd(chunk, ...rest);
    if (!ended) emitStart();
    ended = true;
    return result;
  } as typeof req.end;

  // --- response ---

  let response: httpType.IncomingMessage | undefined;
  let answered: Partial<NetbridgeEvent> = {};
  let readBody = () => ({});
  let cancelAnnounce: (() => void) | undefined;
  let settled = false;
  const settle = (last: Pick<NetbridgeEvent, 'phase' | 'error' | 'cancelled'>) => {
    if (settled) return;
    settled = true;
    forget();
    if (!started) emitStart();
    cancelAnnounce?.();
    const ts = now();
    emit({ ...base, ts, durationMs: ts - start, ...answered, ...readBody(), ...last });
  };
  const forget = atExit(() => settle(processEnded(answered)));

  /** The app itself let go of the call, as opposed to the server. */
  let byApp = false;

  const onAnswer = (res: httpType.IncomingMessage) => {
    if (!started) emitStart();
    // A copy, taken before any listener runs: axios for one deletes
    // content-encoding from the headers once it has read it.
    const headers = { ...res.headers };
    answered = {
      status: res.statusCode,
      statusText: res.statusMessage,
      resHeaders: sanitizeHeaders(headers),
      ttfbMs: now() - start,
    };
    return headers;
  };

  const onResponse = (res: httpType.IncomingMessage) => {
    response = res;
    const headers = onAnswer(res);
    const received = new BodyCollector();
    const timeline = new ChunkTimeline(start);
    readBody = () => ({
      ...asResponseBody(received.read(headers['content-encoding'], headers['content-type'])),
      ...timeline.fields(),
    });

    // Node's parser hands the body to the stream through push(), each piece
    // once and undecoded, whether or not the app gets around to reading it.
    const origPush = res.push;
    res.push = function (this: httpType.IncomingMessage, chunk: any, encoding?: BufferEncoding) {
      if (brokenOff) return false; // Node wraps up what is a complete response to it
      if (chunk !== null) {
        timeline.add(chunkSize(chunk));
        received.push(chunk, encoding);
      } else if (res.complete && !held) settle({ phase: 'end' });
      return origPush.call(this, chunk, encoding);
    } as typeof res.push;

    const origDestroy = res.destroy;
    res.destroy = function (this: httpType.IncomingMessage, err?: Error) {
      if (held) {
        // The connection went away. The app gets to see that after the response.
        brokenOff = () => origDestroy.call(this, err);
        return this;
      }
      // Node calls this too, with an error, when the connection went away.
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ECONNRESET') byApp = true;
      return origDestroy.call(this, err);
    } as typeof res.destroy;

    const origEmit = res.emit;
    res.emit = function (this: httpType.IncomingMessage, event: string | symbol, ...args: any[]) {
      if (event === 'close') {
        if (res.complete) settle({ phase: 'end' });
        // Clients drop the rest of a response they have no use for, such as
        // the body of a redirect. That only matters if they read some of it.
        else if (byApp) settle({ phase: 'end', cancelled: res.readableDidRead || undefined });
        else settle({ phase: 'error', error: 'the connection closed before the response was complete' });
      }
      return (origEmit as any).call(this, event, ...args);
    } as typeof res.emit;
  };

  // A delay-only rule holds the real response back; its body waits in the
  // stream. (Mocked responses are delayed by the collector instead.)
  const holdMs = rule && mockAction(rule) === 'delay' ? (rule.delayMs ?? 0) : 0;
  let held: NodeJS.Timeout | undefined;
  /** The backend closed the connection behind its answer, before the app saw either. */
  let closedBehind = false;
  /** It did so in the middle of the answer: passes that on. */
  let brokenOff: (() => void) | undefined;
  /** The app let go of a call whose answer was being held back. */
  let gaveUp = false;
  let idle: NodeJS.Timeout | undefined;
  /** The app is about to see the response. */
  const deliver = () => {
    if (response?.complete) settle({ phase: 'end' });
    else cancelAnnounce = announceSlowBody({ ...base, phase: 'response', ts: start, ...answered });
  };

  const origDestroy = req.destroy;
  req.destroy = function (this: httpType.ClientRequest, err?: Error) {
    byApp = true;
    if (held) {
      // To the app the backend is still working, so giving up is an error.
      // Node has the response already, and reports that or not, depending on
      // its version.
      cancelLater(held);
      cancelLater(idle);
      held = undefined;
      gaveUp = true;
      answered = {};
      readBody = () => ({});
      const reason = err ?? hangUp();
      settle({ phase: 'error', error: errorText(reason) });
      soon(() => {
        origEmit.call(req, 'error', reason);
        if (closedBehind) req.emit('close');
      });
    }
    return origDestroy.call(this, err);
  } as typeof req.destroy;

  const origEmit = req.emit;
  req.emit = function (this: httpType.ClientRequest, event: string | symbol, ...args: any[]) {
    const pass = () => (origEmit as any).call(this, event, ...args);
    if (event === 'response') {
      onResponse(args[0]);
      if (holdMs > 0) {
        const timeout = args[0].socket?.timeout;
        held = later(() => {
          held = undefined;
          cancelLater(idle);
          deliver();
          // Node throws a response away that nobody listens for.
          if (!pass()) args[0].resume();
          const wrapUp = () => {
            brokenOff?.();
            if (closedBehind) req.emit('close');
          };
          // What did arrive comes first.
          if (brokenOff) later(wrapUp, 0);
          else wrapUp();
        }, holdMs);
        // The app's timeout sits on the connection, which may be gone by then.
        if (timeout) idle = later(() => closedBehind && req.emit('timeout'), timeout);
        return true;
      }
      deliver();
    } else if (event === 'upgrade') {
      // A WebSocket handshake: from here on the connection is the app's.
      onAnswer(args[0]);
      settle({ phase: 'end' });
    } else if (event === 'error') {
      if (gaveUp) return true;
      settle({ phase: 'error', error: errorText(args[0]) });
    } else if (event === 'close') {
      if (held) {
        // Not to be known yet: the app's abort signal lets go of a closed request.
        closedBehind = true;
        return true;
      }
      cancelLater(failing);
      if (!response) settle({ phase: 'error', error: 'closed before a response came' });
    }
    return pass();
  } as typeof req.emit;

  // A `fail` rule: the request errors out like a refused connection.
  let failing: NodeJS.Timeout | undefined;
  if (rule?.fail) {
    const err = Object.assign(new Error(`connect ECONNREFUSED (${rule.fail})`), { code: 'ECONNREFUSED' });
    failing = later(() => req.destroy(err), rule.delayMs ?? 0);
  }
}

function requestHeaders(req: httpType.ClientRequest): Record<string, unknown> {
  try {
    const headers: Record<string, unknown> = req.getHeaders();
    delete headers['x-netbridge-token'];
    // Headers given as an array go straight into the header block.
    return Object.keys(headers).length > 0 ? headers : headerBlock(req);
  } catch {
    return {};
  }
}

/**
 * Send a call a rule answers (or fails) to the collector's /__mock endpoint
 * instead. For a fail rule the collector holds the call until instrument()
 * destroys it. The caller's headers and callback are kept; transport options
 * (agent, TLS, socket) belong to the real target and are dropped.
 */
function mockedRequest(args: unknown[], method: string, rule: MockRule): httpType.ClientRequest {
  const cb = args.find((a) => typeof a === 'function') as ((res: httpType.IncomingMessage) => void) | undefined;
  const options = mergeOptions(args);
  const headers: Record<string, unknown> = {};
  const given = options.headers;
  if (given && typeof given === 'object' && !Array.isArray(given)) {
    // Host names the real target; Origin and Referer would read as a web page
    // to the collector's guard and get the call refused.
    for (const [k, v] of Object.entries(given)) {
      if (!['host', 'origin', 'referer'].includes(k.toLowerCase())) headers[k] = v;
    }
  }
  headers['x-netbridge-token'] = config.token;
  return pristineHttpRequest(
    {
      host: '127.0.0.1',
      port: config.port,
      method,
      path: `/__mock/${encodeURIComponent(rule.id)}`,
      headers: headers as httpType.OutgoingHttpHeaders,
      timeout: options.timeout,
      signal: options.signal,
      agent: ownAgent,
    },
    cb
  );
}

/**
 * Traffic between the parts of a framework, not the app's: Nitro's dev server
 * passes every request it gets on to a worker, over a socket named like this.
 */
const INTERNAL = /^http:\/\/unix:[^:]*nitro-worker-/;

/** Create the request for a call, mocked when a rule says so, and instrument it. */
function request(original: (...args: any[]) => httpType.ClientRequest, protocol: string, args: any[]) {
  let target: { url: string; method: string } | undefined;
  let rule: MockRule | undefined;
  try {
    target = buildUrl(protocol, args);
    // A CONNECT opens a tunnel through a proxy: the calls made through it are
    // captured themselves.
    if (target.method === 'CONNECT' || isOwnTraffic(target.url) || INTERNAL.test(target.url)) target = undefined;
    else rule = mockFor(target.method, target.url);
  } catch {
    target = undefined;
  }
  // A rule that answers or fails never reaches the real backend: a failing
  // POST must not have its side effects.
  const req =
    target && rule && mockAction(rule) !== 'delay' ? mockedRequest(args, target.method, rule) : original(...args);
  try {
    if (target) instrument(req, target.url, target.method, rule);
  } catch {
    /* never break the host app */
  }
  return req;
}

function wrapModule(mod: typeof httpType, protocol: 'http' | 'https'): void {
  const origRequest: RequestFn = mod.request.bind(mod);

  mod.request = function (...args: any[]) {
    return request(origRequest as any, protocol, args);
  } as RequestFn;

  // http.get does NOT call the patched exports.request (it closes over the
  // internal function), so wrap it separately. This is all it does.
  mod.get = function (...args: any[]) {
    const req = request(origRequest as any, protocol, args);
    req.end();
    return req;
  } as typeof mod.get;
}

export function patchHttp(): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const http = require('http') as typeof httpType;
  const https = require('https') as typeof httpType;
  wrapModule(http, 'http');
  wrapModule(https, 'https');
}
