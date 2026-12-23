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
import type * as netType from 'net';
import { tokensInHeaders } from '../protocol';
import type { NetbridgeEvent } from '../protocol';
import { setting } from '../settings';
import { lookAtFetch } from './cached';
import { now } from './clock';
import { type InboundContext, runInbound } from './context';
import { serverAction } from './next';
import { config, emit, headerBlock, nextId, sanitizeHeaders, withoutCredentials } from './shared';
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
}

/** How it went. */
export type Ending = Pick<NetbridgeEvent, 'status' | 'statusText' | 'resHeaders' | 'error'> & { phase: 'end' | 'error' };

/**
 * The context for the handler of a request. Most requests make no call: only
 * for those that do `arrival` is asked, and `ending` once it is closed.
 */
export function newInbound(arrival: () => Arrival, ending: () => Ending): InboundContext & { close(): void } {
  const id = nextId();
  const ts = now();
  let base: Pick<NetbridgeEvent, 'id' | 'pid' | 'source' | 'method' | 'url'> | undefined;
  let closedAt: number | undefined;
  const finish = (at: number) => base && emit({ ...base, ts: at, durationMs: at - ts, ...ending() });
  const ctx: InboundContext & { close(): void } = {
    id,
    open() {
      if (base) return;
      const { method, url, headers } = arrival();
      base = { id, pid: process.pid, source: 'inbound', method, url };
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

function track(req: httpType.IncomingMessage, res: httpType.ServerResponse): InboundContext {
  // Now, as a router may cut off a part of the url for the handler.
  const method = (req.method || 'GET').toUpperCase();
  const url = urlOf(req);
  const ctx = newInbound(
    () => ({ method, url, headers: req.headers }),
    () => {
      // An HTTP/2 stream the client cancelled counts as finished, though the app never ended it.
      if (!res.writableEnded || !res.writableFinished) {
        return { phase: 'error', error: 'connection closed before the response finished' };
      }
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

  if (overlay) injectOverlay(req, res, ctx.id);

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

function contextOf(req: httpType.IncomingMessage, res: httpType.ServerResponse): InboundContext | undefined {
  if (!req?.headers || typeof res?.writeHead !== 'function') return undefined;
  let ctx = contexts.get(req);
  if (!ctx) {
    ctx = track(req, res);
    contexts.set(req, ctx);
  }
  return ctx;
}

function patchEmit(proto: netType.Server): void {
  const original = proto.emit as (this: netType.Server, event: string | symbol, ...args: any[]) => boolean;
  proto.emit = function (this: netType.Server, event: string | symbol, ...args: any[]) {
    if (REQUEST_EVENTS.has(event)) {
      let ctx: InboundContext | undefined;
      try {
        lookAtFetch();
        ctx = contextOf(args[0], args[1]);
      } catch {
        /* never break the host app */
      }
      if (ctx) return runInbound(ctx, () => original.call(this, event, ...args));
    } else if (event === 'listening') {
      try {
        const address = this.address();
        if (address && typeof address === 'object') reportPort(address.port);
      } catch {
        /* never break the host app */
      }
    }
    return original.call(this, event, ...args);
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
