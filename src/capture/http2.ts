/**
 * Calls over HTTP/2 through Node's http2 module: those of got and axios with
 * HTTP/2 turned on, of gRPC clients, and of an app that uses the module itself.
 * fetch and undici use it too for a server that speaks HTTP/2. They are
 * captured on their own, and left out here.
 *
 * What happens to a stream is read the way http.ts does it: from what passes
 * through its write(), push() and emit(), without a listener of ours.
 */
import type * as http2Type from 'http2';
import { isGrpc } from '../grpc';
import { tokensInHeaders } from '../protocol';
import { Call } from './call';
import { soon } from './clock';
import { isConnecting } from './grpc';
import {
  BodyCollector,
  asRequestBody,
  asResponseBody,
  asTrailers,
  chunkSize,
  errorText,
  sanitizeHeaders,
  withoutCredentials,
} from './shared';

type Headers = Record<string, unknown>;
type Session = http2Type.ClientHttp2Session;
type Stream = http2Type.ClientHttp2Stream;

/** The url in the headers of a request. */
export const urlOfStream = (headers: Headers) =>
  withoutCredentials(`${headers[':scheme']}://${headers[':authority'] ?? headers.host}${headers[':path'] ?? ''}`);

/** Headers without `:path` and the others that HTTP/2 keeps among them. */
export function withoutPseudo(headers: Headers): Headers {
  const out: Headers = {};
  for (const [given, value] of Object.entries(headers)) {
    if (given.startsWith(':')) continue;
    const name = given.toLowerCase();
    // HTTP/2 likes to have each cookie on its own.
    out[name] = name === 'cookie' && Array.isArray(value) ? value.join('; ') : value;
  }
  return out;
}

/** A body as event fields. In gRPC each message is compressed on its own. */
const readBody = (body: BodyCollector, headers: Headers) =>
  body.read(String(headers['grpc-encoding'] ?? headers['content-encoding'] ?? ''), String(headers['content-type'] ?? ''));

/** Whether the connection is gone, rather than a stream on it closed. */
function isGone(session: http2Type.Http2Session | undefined): boolean {
  try {
    return !session || session.destroyed || session.socket.destroyed;
  } catch {
    return true; // it has no socket anymore
  }
}

function instrument(stream: Stream, asked: Headers): void {
  const headers = withoutPseudo(asked);
  const method = String(asked[':method'] ?? 'GET').toUpperCase();
  const url = urlOfStream(asked);
  const sent = new BodyCollector();
  const received = new BodyCollector();
  let answer: Headers = {};
  const source = isGrpc(String(headers['content-type'] ?? '')) ? 'grpc' : 'http2';
  const call = new Call({ source, method, url }, {
    request: () => ({
      reqHeaders: sanitizeHeaders(headers),
      reqTokens: tokensInHeaders(headers),
      ...asRequestBody(readBody(sent, headers)),
    }),
    response: () => asResponseBody(readBody(received, answer)),
  });

  const original = {
    write: stream.write as (...args: any[]) => boolean,
    end: stream.end as (...args: any[]) => Stream,
    push: stream.push as (...args: any[]) => boolean,
    emit: stream.emit as (...args: any[]) => boolean,
    destroy: stream.destroy as (...args: any[]) => Stream,
    close: stream.close as (...args: any[]) => void,
  };

  // The encoding is only there for a piece that is a string. A callback can be in its place.
  const take = (chunk: unknown, encoding: unknown) => sent.push(chunk, typeof encoding === 'string' ? encoding : undefined);
  let ending = false;
  stream.write = function (this: Stream, chunk: any, ...rest: any[]) {
    if (!ending) {
      take(chunk, rest[0]);
      call.sent();
    }
    return original.write.call(this, chunk, ...rest);
  } as typeof stream.write;
  stream.end = function (this: Stream, chunk?: any, ...rest: any[]) {
    if (this.writableEnded) return original.end.call(this, chunk, ...rest);
    take(chunk, rest[0]);
    ending = true;
    const result = original.end.call(this, chunk, ...rest);
    ending = false;
    call.sent(true);
    return result;
  } as typeof stream.end;

  stream.push = function (this: Stream, chunk: any, encoding?: BufferEncoding) {
    if (chunk !== null) {
      received.push(chunk, encoding);
      call.got(chunkSize(chunk));
    } else if (!this.destroyed && !this.closed && this.rstCode === 0 && !isGone(this.session)) {
      // All of it is here, whether the app reads it or not. The headers and
      // trailers that came with it are about to be emitted.
      soon(() => call.hasStatus && call.end({ phase: 'end' }));
    }
    return original.push.call(this, chunk, encoding);
  } as typeof stream.push;

  /** The app itself let go of the call, as opposed to the server. */
  let byApp = false;
  stream.emit = function (this: Stream, event: string | symbol, ...args: any[]) {
    if (event === 'response') {
      // A copy: the app may change them.
      answer = withoutPseudo(args[0]);
      call.answer({ status: Number(args[0][':status']), resHeaders: sanitizeHeaders(answer) });
    } else if (event === 'trailers') {
      call.answer({ resTrailers: asTrailers(withoutPseudo(args[0])) });
    } else if (event === 'error') {
      byApp ||= args[0]?.name === 'AbortError';
      if (byApp && call.hasStatus) call.end({ phase: 'end', cancelled: true });
      else call.end({ phase: 'error', error: errorText(args[0]) });
    } else if (event === 'close') {
      if (!call.hasStatus) call.end({ phase: 'error', error: 'closed before a response came' });
      else if (byApp) call.end({ phase: 'end', cancelled: true });
      else call.end({ phase: 'error', error: 'the connection closed before the response was complete' });
    }
    return original.emit.call(this, event, ...args);
  } as typeof stream.emit;

  // Node calls these two as well, for streams that are closed already, or when
  // the connection is gone.
  const letGo = () => {
    if (!stream.closed && !stream.destroyed && !isGone(stream.session)) byApp = true;
  };
  stream.destroy = function (this: Stream, err?: Error) {
    if (!String((err as NodeJS.ErrnoException | undefined)?.code).startsWith('ERR_HTTP2')) letGo();
    return original.destroy.call(this, err);
  } as typeof stream.destroy;
  stream.close = function (this: Stream, ...args: any[]) {
    letGo();
    return original.close.apply(this, args);
  } as typeof stream.close;

  // Without a body the app has nothing to write or end.
  if (stream.writableEnded || method === 'GET' || method === 'HEAD') call.sent(true);
}

/** undici keeps the count of its streams on each session it makes, and Node's own fetch is undici. */
const ofUndici = (session: Session) => Object.getOwnPropertySymbols(session).some((key) => key.description === 'open streams');

/** The connections of grpc-js, whose calls grpc.ts tells of. */
const ofGrpc = new WeakSet<Session>();

const patched = new WeakSet<object>();

function patchRequest(proto: Session): void {
  if (patched.has(proto) || !Object.hasOwn(proto, 'request')) return;
  patched.add(proto);
  const original = proto.request as (...args: any[]) => Stream;
  proto.request = function (this: Session, ...args: any[]) {
    const stream = original.apply(this, args);
    try {
      const { sentHeaders } = stream;
      // A CONNECT opens a tunnel, such as for a WebSocket.
      const isCall = sentHeaders && sentHeaders[':method'] !== 'CONNECT';
      if (isCall && !ofUndici(this) && !ofGrpc.has(this)) instrument(stream, sentHeaders);
    } catch {
      /* never break the host app */
    }
    return stream;
  } as typeof proto.request;
}

export function patchHttp2(): void {
  let http2: typeof http2Type;
  try {
    http2 = require('http2');
  } catch {
    return; // a Node that was built without crypto
  }
  const original = http2.connect as (...args: any[]) => Session;
  // The class of a session is not among the exports: the first one tells.
  http2.connect = function (this: unknown, ...args: any[]) {
    const session = original.apply(this, args);
    try {
      if (isConnecting()) ofGrpc.add(session);
      patchRequest(Object.getPrototypeOf(session));
    } catch {
      /* never break the host app */
    }
    return session;
  } as typeof http2.connect;
}
