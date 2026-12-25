/**
 * Inbound requests: the ones the app's own server receives. Each request's
 * handler runs inside a correlation context (see context.ts), so the calls it
 * makes are grouped under it. An inbound request is recorded only once it
 * makes an outbound call: static files and HMR pings stay out of the list.
 *
 * Also reports the ports the app listens on (the DevTools panel uses them to
 * pick the collector of the page being inspected) and, with --overlay, adds
 * the netbridge bubble to the app's HTML pages.
 */
import type { EventEmitter } from 'events';
import type * as httpType from 'http';
import type * as http2Type from 'http2';
import type * as netType from 'net';
import { tokensInHeaders } from '../protocol';
import type { NetbridgeEvent } from '../protocol';
import { setting } from '../settings';
import { lookAtFetch } from './cached';
import { now } from './clock';
import { type InboundContext, runInbound } from './context';
import { urlOfStream, withoutPseudo } from './http2';
import { takeRequest, takeUpgrade } from './metro';
import { serverAction } from './next';
import { asTrailers, config, emit, headerBlock, nextId, sanitizeHeaders, withoutCredentials } from './shared';
import { send } from './transport';

const overlay = setting('NETBRIDGE_OVERLAY') === '1';

/** The url a request came in for. */
function urlOf(req: httpType.IncomingMessage): string {
  const { url = '/', headers, socket } = req;
  // A forward proxy is asked for a whole one.
  if (/^https?:\/\//i.test(url)) return withoutCredentials(url);
  const scheme = headers[':scheme'] ?? ((socket as { encrypted?: boolean })?.encrypted ? 'https' : 'http');
  return `${scheme}://${headers.host || headers[':authority'] || 'localhost'}${url}`;
}

/** What there is to know of a request, whatever kind of server got it. */
export interface Arrival {
  method: string;
  url: string;
  headers: Record<string, unknown>;
  http2?: boolean;
}

/** How it went. */
export type Ending = Pick<NetbridgeEvent, 'status' | 'statusText' | 'resHeaders' | 'resTrailers' | 'error'> & {
  phase: 'end' | 'error';
};

const UNFINISHED: Ending = { phase: 'error', error: 'connection closed before the response finished' };

/**
 * The context for the handler of a request. Most requests make no call: only
 * for those that do `arrival` is asked, and `ending` once it is closed.
 */
export function newInbound(arrival: () => Arrival, ending: () => Ending): InboundContext & { close(): void } {
  const id = nextId();
  const ts = now();
  let base: Pick<NetbridgeEvent, 'id' | 'pid' | 'source' | 'method' | 'url' | 'http2'> | undefined;
  let closedAt: number | undefined;
  const finish = (at: number) => base && emit({ ...base, ts: at, durationMs: at - ts, ...ending() });
  const ctx: InboundContext & { close(): void } = {
    id,
    open() {
      if (base) return;
      const { method, url, headers, http2 } = arrival();
      base = { id, pid: process.pid, source: 'inbound', method, url, http2 };
      const action = headers['next-action'];
      emit({
        ...base,
        phase: 'start',
        ts,
        reqHeaders: sanitizeHeaders(headers),
        reqTokens: tokensInHeaders(headers),
        serverAction: typeof action === 'string' && action ? serverAction(action) : undefined,
      });
      // A call made after the response went out (fire-and-forget work).
      if (closedAt !== undefined) finish(closedAt);
    },
    close() {
      if (closedAt !== undefined) return;
      closedAt = ctx.idleSince = now();
      finish(closedAt);
    },
  };
  return ctx;
}

/**
 * How the response on an HTTP/2 stream ends. When the client goes away Node
 * ends it too, after it has said `aborted`. Bun says that of complete ones as
 * well, but not before the app has begun to end them.
 */
function endingOf(stream: http2Type.ServerHttp2Stream): { isLast(event: string | symbol): boolean; ending(): Ending } {
  const respond = stream.respond as (...args: any[]) => void;
  const end = stream.end as (...args: any[]) => typeof stream;
  let responding = false;
  let endedBy: 'app' | 'client' | undefined;
  /** There was nothing after them that could have been cut off. */
  let onlyHeaders = false;
  stream.respond = function (this: typeof stream, ...args: any[]) {
    responding = true;
    try {
      return respond.apply(this, args);
    } finally {
      responding = false;
    }
  };
  stream.end = function (this: typeof stream, ...args: any[]) {
    endedBy ??= 'app';
    onlyHeaders ||= responding;
    return end.apply(this, args);
  } as typeof stream.end;
  return {
    isLast(event) {
      if (event === 'aborted' && !responding) endedBy ??= 'client';
      // Bun 1.3 says no `close` of a response without a body.
      return event === 'close' || (event === 'finish' && onlyHeaders);
    },
    ending() {
      const { sentHeaders, sentTrailers, rstCode } = stream;
      if (!sentHeaders || !(onlyHeaders || (endedBy === 'app' && rstCode === 0))) return UNFINISHED;
      return {
        phase: 'end',
        status: Number(sentHeaders[':status']),
        resHeaders: sanitizeHeaders(withoutPseudo(sentHeaders)),
        resTrailers: asTrailers(sentTrailers && withoutPseudo(sentTrailers)),
      };
    },
  };
}

function track(req: httpType.IncomingMessage, res: httpType.ServerResponse): InboundContext {
  // Now, as a router may cut off a part of the url for the handler.
  const method = (req.method || 'GET').toUpperCase();
  const url = urlOf(req);
  const stream = req.httpVersionMajor > 1 ? (req as unknown as http2Type.Http2ServerRequest).stream : undefined;
  const onStream = stream && endingOf(stream);
  const ctx = newInbound(
    () => ({ method, url, ...(stream ? { headers: withoutPseudo(req.headers), http2: true } : { headers: req.headers }) }),
    onStream
      ? onStream.ending
      : () => {
          if (!res.writableEnded || !res.writableFinished) return UNFINISHED;
          return {
            phase: 'end',
            status: res.statusCode,
            statusText: res.statusMessage,
            resHeaders: sanitizeHeaders(typeof res.getHeaders === 'function' ? { ...res.getHeaders(), ...headerBlock(res) } : {}),
          };
        }
  );
  // A response still waiting for its turn on a connection that went away
  // doesn't hear of that.
  keepContext(req, ctx, (event) => event === 'aborted' && !res.socket && ctx.close());
  keepContext(res, ctx, (event) => event === 'close' && ctx.close());
  if (onStream) keepContext(stream, ctx, (event) => onStream.isLast(event) && ctx.close());

  if (overlay) injectOverlay(req, res, ctx.id);

  return ctx;
}

/** The same for an app that takes the streams of HTTP/2 themselves, as a gRPC server does. */
function trackStream(stream: http2Type.ServerHttp2Stream, headers: http2Type.IncomingHttpHeaders): InboundContext {
  const method = String(headers[':method']);
  const url = urlOfStream(headers);
  const { isLast, ending } = endingOf(stream);
  const ctx = newInbound(() => ({ method, url, headers: withoutPseudo(headers), http2: true }), ending);
  keepContext(stream, ctx, (event) => isLast(event) && ctx.close());
  return ctx;
}

/**
 * Run an emitter's listeners in the request's context. Node emits a body's
 * events in the connection's, which would lose the calls a handler makes once
 * it has read the body: `req.on('end', () => fetch(...))`.
 */
function keepContext(emitter: EventEmitter, ctx: InboundContext, onEvent?: (event: string | symbol) => void): void {
  const original = emitter.emit;
  emitter.emit = function (this: EventEmitter, event: string | symbol, ...args: any[]) {
    onEvent?.(event);
    return runInbound(ctx, () => original.call(this, event, ...args));
  };
}

// ---------------------------------------------------------------------------
// --overlay: append a script tag to HTML documents. The script lives on the
// collector and draws the bubble in an iframe of its own, so captured data
// never enters the app's page.
// ---------------------------------------------------------------------------

function injectOverlay(req: httpType.IncomingMessage, res: httpType.ServerResponse, traceId: string): void {
  if (req.method !== 'GET' || req.headers['sec-fetch-dest'] !== 'document') return;
  // Ask for an uncompressed page: a script tag can't be appended to gzip.
  delete req.headers['accept-encoding'];

  let decided = false;
  let inject = false;
  const decide = (given: Header[] = [], status = res.statusCode) => {
    if (decided) return;
    decided = true;
    const get = (name: string) => String(given.find(([key]) => key === name)?.[1] ?? res.getHeader(name) ?? '');
    inject =
      Number(status) === 200 &&
      /^text\/html/i.test(get('content-type')) &&
      !get('content-encoding') &&
      !get('content-security-policy');
    // The page grows by a script tag, so a declared length would be wrong.
    if (inject) res.removeHeader('content-length');
  };

  const origWriteHead = res.writeHead;
  res.writeHead = function (this: httpType.ServerResponse, ...args: any[]) {
    try {
      const at = args.findIndex((a, i) => i > 0 && a && typeof a === 'object');
      // writeHead sets statusCode itself, after this wrapper runs.
      decide(at < 0 ? [] : headerList(args[at]), args[0]);
      // The app may use its object again: it stays as it is.
      if (inject && at > 0) args[at] = withoutLength(args[at]);
    } catch {
      /* never break the host app */
    }
    return (origWriteHead as any).apply(this, args);
  } as typeof res.writeHead;

  const origEnd = res.end;
  res.end = function (this: httpType.ServerResponse, ...args: any[]) {
    try {
      // A second end() is a no-op without netbridge; it must stay one.
      if (res.writableEnded) return (origEnd as any).apply(this, args);
      if (!res.headersSent) decide();
      if (inject) {
        inject = false;
        const tag = `<script src="http://127.0.0.1:${config.port}/overlay.js" data-trace="${traceId}" async></script>`;
        const cb = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
        if (args.length > 0 && args[0] != null) res.write(args[0], args[1]);
        return (origEnd as any).call(this, tag, 'utf8', cb);
      }
    } catch {
      /* fall through to the untouched end */
    }
    return (origEnd as any).apply(this, args);
  } as typeof res.end;
}

type Header = [name: string, value: unknown];

/**
 * The headers in what writeHead() takes: an object, a flat list of names and
 * values, or a list of pairs. The names in lower case.
 */
function headerList(given: object): Header[] {
  if (!Array.isArray(given)) return Object.entries(given).map(([name, value]) => [name.toLowerCase(), value]);
  if (Array.isArray(given[0])) return given.map(([name, value]) => [String(name).toLowerCase(), value]);
  const out: Header[] = [];
  for (let i = 0; i + 1 < given.length; i += 2) out.push([String(given[i]).toLowerCase(), given[i + 1]]);
  return out;
}

/** The same headers, in the same form, less the content-length. */
function withoutLength(given: object): object {
  const isLength = (name: unknown) => String(name).toLowerCase() === 'content-length';
  if (!Array.isArray(given)) return Object.fromEntries(Object.entries(given).filter(([name]) => !isLength(name)));
  if (Array.isArray(given[0])) return given.filter(([name]) => !isLength(name));
  return given.filter((_, i) => !isLength(given[i - (i % 2)]));
}

// ---------------------------------------------------------------------------

/** Tell the collector about a port the app listens on. A server on a Unix socket has none. */
export function reportPort(port: number | undefined): void {
  if (port) send({ kind: 'listen', pid: process.pid, port });
}

/** What a server calls a request: the last two, when the client asks before it sends the body. */
const REQUEST_EVENTS = new Set<string | symbol>(['request', 'checkContinue', 'checkExpectation']);

/** The context of each request, which one server may pass on to another. */
const contexts = new WeakMap<object, InboundContext>();

function contextOf(request: object, track: () => InboundContext): InboundContext {
  let ctx = contexts.get(request);
  if (!ctx) {
    ctx = track();
    contexts.set(request, ctx);
  }
  return ctx;
}

/** The context for what `server` is about to tell the app of, if that is a request. */
function contextFor(server: netType.Server, event: string | symbol, args: any[]): InboundContext | undefined {
  if (REQUEST_EVENTS.has(event)) {
    lookAtFetch();
    const [req, res] = args;
    return req?.headers && typeof res?.writeHead === 'function' ? contextOf(req, () => track(req, res)) : undefined;
  }
  if (event !== 'stream') return undefined;
  // Node itself listens for them to make the requests that the app listens for.
  const ofNode = server.listenerCount('request') > 0 ? 1 : 0;
  const [stream, headers] = args;
  if (server.listenerCount('stream') <= ofNode || !headers?.[':method']) return undefined;
  return contextOf(stream, () => trackStream(stream, headers));
}

function patchEmit(proto: netType.Server): void {
  const original = proto.emit as (this: netType.Server, event: string | symbol, ...args: any[]) => boolean;
  proto.emit = function (this: netType.Server, event: string | symbol, ...args: any[]) {
    let ctx: InboundContext | undefined;
    try {
      if (event === 'listening') {
        const address = this.address();
        if (address && typeof address === 'object') reportPort(address.port);
      } else if (event === 'request' && args[1] && takeRequest(args[0], args[1])) {
        return true;
      } else if (event === 'upgrade' && takeUpgrade(args[0], args[1])) {
        return true;
      } else {
        ctx = contextFor(this, event, args);
      }
    } catch {
      /* never break the host app */
    }
    const emitted = () => original.call(this, event, ...args);
    return ctx ? runInbound(ctx, emitted) : emitted();
  } as typeof proto.emit;
}

export function patchInbound(): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Server } = require('net') as typeof netType;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const http = require('http') as typeof httpType;
  // Servers of every kind (http, https, http2) are a net.Server. On Bun one of http is not.
  patchEmit(Server.prototype);
  if (!(http.Server.prototype instanceof Server)) patchEmit(http.Server.prototype);
}
