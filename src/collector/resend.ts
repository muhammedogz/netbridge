/**
 * Request replay (POST /api/resend): validates a resend payload against the
 * captured entry it refers to, then re-issues it from the collector process.
 */
import * as http from 'http';
import * as http2 from 'http2';
import * as https from 'https';
import type { Readable } from 'stream';
import { asResponseBody, readBody } from '../bodies';
import {
  BodyCollector,
  ChunkTimeline,
  asTrailers,
  chunkSize,
  errorText,
  nextId,
  sanitizeHeaders,
  withoutCredentials,
} from '../capture/shared';
import { encodeBodyText } from '../charset';
import { isGrpc } from '../grpc';
import { REDACTED, isHttp2, otherCharset, overSocket, tokensInHeaders } from '../protocol';
import type { BodyEncoding, Entry, NetbridgeEvent } from '../protocol';

const RESEND_TIMEOUT_MS = 30_000;

// Computed / hop-by-hop headers: http.request recomputes these, and a stale
// captured value (content-length after a body edit, the original host) breaks
// the send.
const DROP_ON_RESEND = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'expect',
  'upgrade',
  'keep-alive',
  'proxy-connection',
  'accept-encoding',
]);

/** What fetch adds on its own, and plenty of servers insist on. */
const DEFAULT_HEADERS: Record<string, string> = { accept: '*/*', 'user-agent': 'node' };
/** What netbridge can decode, whatever the app asked for. */
const ACCEPT_ENCODING = 'gzip, deflate, br';

// RFC 9110 token: the only characters legal in an HTTP header name.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export interface ResendSpec {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Of the default headers, those left out on purpose. */
  without?: ReadonlySet<string>;
  body?: string;
  bodyEncoding?: BodyEncoding;
  /** The text goes out as UTF-8, whatever the content-type says: so did the original. */
  bodyIsUtf8?: boolean;
  /** The inherited captured body was truncated: the replay is lossy. */
  bodyTruncated?: boolean;
  /** Go over HTTP/2. Without TLS, a server for that understands nothing else. */
  http2?: boolean;
  replayOf?: string;
}

export type ParseResult = { spec: ResendSpec } | { status: number; error: string };

/**
 * The headers to send: the captured ones with `given` on top (null leaves one
 * out), or `given` alone. A string is an error message.
 */
function mergeHeaders(captured: Record<string, string>, given: unknown, replace: boolean): Record<string, string> | string {
  const headers = replace ? {} : { ...captured };
  if (given === undefined) return headers;
  // Only a flat object of primitive values, names limited to RFC 9110 tokens,
  // values without CR/LF. Anything else is a caller bug that must surface as a
  // 400, not as garbage on the wire.
  if (!given || typeof given !== 'object' || Array.isArray(given)) return 'headers must be an object of string values';
  for (const [k, v] of Object.entries(given)) {
    if (!HEADER_NAME.test(k)) return `invalid header name: ${JSON.stringify(k)}`;
    const name = k.toLowerCase();
    if (v === null) {
      delete headers[name];
      continue;
    }
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      return `header ${JSON.stringify(k)} must be a string`;
    }
    const value = String(v);
    if (/[\r\n]/.test(value)) return `invalid header value for ${JSON.stringify(k)}`;
    headers[name] = value;
  }
  return headers;
}

const sendsBody = (method: string) => method !== 'GET' && method !== 'HEAD';

/**
 * Turn a resend payload into a spec. Fields the payload leaves out are
 * inherited from the captured entry named by `id`.
 *
 * A Unix socket has to be one that the app itself has called. Such a file says
 * who may use it, and that of Docker is as good as the password of root. We are
 * that user. But whoever can connect to our port need not be: it can be another
 * user, a container, or an agent in a sandbox.
 */
export function parseResend(payload: unknown, lookup: (id: string) => Entry | undefined, isCalled: (socket: string) => boolean): ParseResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 400, error: 'invalid JSON body' };
  }
  const p = payload as Record<string, unknown>;
  const base = p.id != null ? lookup(String(p.id)) : undefined;
  if (p.id != null && !base) return { status: 404, error: `unknown request id: ${String(p.id)}` };
  if (base?.source === 'grpc' || (base?.source === 'inbound' && isGrpc(base.reqHeaders?.['content-type']))) {
    return { status: 400, error: "netbridge can't resend a gRPC call: use grpcurl" };
  }

  const method = String(p.method ?? base?.method ?? '').toUpperCase();
  if (!/^[A-Z][A-Z-]*$/.test(method)) return { status: 400, error: 'invalid or missing method' };

  const url = String(p.url ?? base?.url ?? '');
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
  } catch {
    return { status: 400, error: 'invalid or missing url (http/https only)' };
  }
  const { socket } = overSocket(url) ?? {};
  if (socket !== undefined && !isCalled(socket)) return { status: 403, error: `the app has made no call over the Unix socket ${socket}` };

  const headers = mergeHeaders(base?.reqHeaders ?? {}, p.headers, p.replaceHeaders === true);
  if (typeof headers === 'string') return { status: 400, error: headers };
  const named = [...Object.keys(base?.reqHeaders ?? {}), ...Object.keys(p.headers ?? {}).map((name) => name.toLowerCase())];
  const without = new Set(named.filter((name) => !(name in headers)));

  // Body: a string, null (send no body, even if the original had one), or
  // absent (inherit the captured body, including its truncation).
  let body: string | undefined;
  let bodyEncoding: BodyEncoding | undefined;
  let bodyTruncated = false;
  if (p.body === null) {
    body = undefined;
  } else if (typeof p.body === 'string') {
    body = p.body;
    bodyEncoding = p.bodyEncoding === 'base64' ? 'base64' : 'utf8';
  } else if (p.body !== undefined) {
    return { status: 400, error: 'body must be a string (or null for no body)' };
  } else {
    if (base?.source === 'inbound' && sendsBody(method)) {
      return {
        status: 400,
        error: 'the body of an inbound request is not captured: pass it as "body" (or null to send none)',
      };
    }
    // A GET that had a body keeps it. A POST turned into a GET leaves its own behind.
    if (sendsBody(method) || method === base?.method) {
      body = base?.reqBody;
      bodyEncoding = base?.reqBodyEncoding;
      bodyTruncated = base?.reqBodyTruncated === true;
    }
  }

  return {
    spec: {
      method,
      url,
      headers,
      without,
      body,
      bodyEncoding,
      bodyIsUtf8: base?.reqBody != null && base.reqBodyEncoding !== 'base64' && !base.reqBodyCharset,
      bodyTruncated,
      http2: base && isHttp2(base),
      replayOf: p.id != null ? String(p.id) : undefined,
    },
  };
}

/** What there is of a response before its body. */
interface Answer {
  status?: number;
  statusText?: string;
  headers: http.IncomingHttpHeaders;
  body: Readable;
  /** Here once the body is. */
  trailers?: http.IncomingHttpHeaders;
}

/** Send a request over HTTP/1.1. Returns what can be stopped, and has `close` and `error` events. */
function overHttp1(url: string, method: string, headers: Record<string, string>, body: Buffer | undefined, onAnswer: (answer: Answer) => void) {
  const { socket: socketPath, path } = overSocket(url) ?? {};
  const over = new URL(url).protocol === 'https:' ? https : http;
  const req = socketPath ? over.request({ socketPath, path, method, headers }) : over.request(url, { method, headers });
  req.on('response', (res) => onAnswer({ status: res.statusCode, statusText: res.statusMessage, headers: res.headers, body: res }));
  return req.end(body);
}

function overHttp2(url: string, method: string, headers: Record<string, string>, body: Buffer | undefined, onAnswer: (answer: Answer) => void) {
  const { origin, pathname, search } = new URL(url);
  const session = http2.connect(origin);
  session.on('error', () => {}); // the stream has it too
  let stream: http2.ClientHttp2Stream;
  try {
    stream = session.request({ ...headers, ':method': method, ':path': pathname + search }, { endStream: !body });
  } catch (err) {
    session.destroy();
    throw err; // a header that HTTP/2 doesn't have
  }
  stream.on('close', () => session.destroy());
  stream.on('response', ({ ':status': status, ...headers }) => {
    const answer: Answer = { status, headers, body: stream };
    stream.on('trailers', (trailers) => (answer.trailers = trailers));
    onAnswer(answer);
  });
  return body ? stream.end(body) : stream;
}

/**
 * Re-issue a request. The capture layer only instruments the app process, so
 * replay events are synthesized here and handed to `record`, which puts them
 * in the table and on the live feed. Resolves with the replay's id.
 *
 * Sent through http.request rather than fetch: it takes a body on a GET (as
 * Elasticsearch's API does), adds no headers of its own, and never follows a
 * redirect, so a 302 stays a 302.
 */
export function executeResend(spec: ResendSpec, record: (e: NetbridgeEvent) => void): Promise<string> {
  const id = nextId();
  const started = Date.now();
  const url = withoutCredentials(spec.url);
  const base = { id, pid: process.pid, source: 'replay' as const, method: spec.method, url, http2: spec.http2 || undefined };
  let headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.headers)) {
    const lower = k.toLowerCase();
    // A redacted value would be guaranteed garbage auth: drop it.
    if (!DROP_ON_RESEND.has(lower) && !v.includes(REDACTED)) headers[lower] = v;
  }
  let body: Buffer | undefined;
  let charset: string | undefined;
  if (spec.body && spec.bodyEncoding === 'base64') {
    body = Buffer.from(spec.body, 'base64');
  } else if (spec.body && spec.bodyIsUtf8) {
    body = Buffer.from(spec.body);
  } else if (spec.body) {
    ({ bytes: body, headers } = encodeBodyText(spec.body, headers));
    charset = otherCharset(headers['content-type']);
  }
  const defaults = Object.fromEntries(Object.entries(DEFAULT_HEADERS).filter(([name]) => !spec.without?.has(name)));
  record({
    ...base,
    phase: 'start',
    ts: started,
    // Re-sanitize for the store: a user-re-entered token goes on the wire but
    // must never sit unredacted in the buffer or the SSE stream.
    reqHeaders: sanitizeHeaders(headers),
    reqTokens: tokensInHeaders(headers),
    ...(body ? { reqBody: spec.body, reqBodyEncoding: spec.bodyEncoding ?? 'utf8', reqBodyCharset: charset } : {}),
    // Mark a lossy replay: the sent body is the truncated captured prefix.
    ...(body && spec.bodyTruncated ? { reqBodyTruncated: true } : {}),
    ...(spec.replayOf ? { replayOf: spec.replayOf } : {}),
  });

  return new Promise((resolve) => {
    const received = new BodyCollector();
    const timeline = new ChunkTimeline(started);
    let answered: Partial<NetbridgeEvent> = {};
    let res: Answer | undefined;
    let settled = false;
    const settle = (phase: 'end' | 'error', more?: Partial<NetbridgeEvent>) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      const ts = Date.now();
      record({
        ...base,
        phase,
        ts,
        durationMs: ts - started,
        ...answered,
        resTrailers: asTrailers(res?.trailers),
        ...asResponseBody(readBody(received.raw(res?.headers['content-encoding'], res?.headers['content-type']))),
        ...timeline.fields(),
        ...more,
      });
      resolve(id);
    };
    const fail = (err: unknown) => settle('error', { error: errorText(err) });

    let req: ReturnType<typeof overHttp1> | ReturnType<typeof overHttp2> | undefined;
    const deadline = setTimeout(() => {
      // An endless stream has said enough by now; no answer at all is an error.
      if (res) settle('end', { cancelled: true });
      else settle('error', { error: `no answer within ${RESEND_TIMEOUT_MS / 1000} s` });
      req?.destroy();
    }, RESEND_TIMEOUT_MS);

    const whenAnswered = (answer: Answer) => {
      res = answer;
      answered = {
        status: answer.status,
        statusText: answer.statusText,
        resHeaders: sanitizeHeaders(answer.headers),
        ttfbMs: Date.now() - started,
      };
      record({ ...base, phase: 'response', ts: started, ...answered });
      answer.body.on('data', (chunk: Buffer) => {
        timeline.add(chunkSize(chunk));
        received.push(chunk);
      });
      // A stream of HTTP/2 says so as well when its connection is gone, but only once it is destroyed.
      answer.body.on('end', () => (answer.body.destroyed ? undefined : settle('end')));
      answer.body.on('error', fail);
      answer.body.on('close', () => fail(new Error('the connection closed before the response was complete')));
    };

    try {
      const all = {
        ...defaults,
        'accept-encoding': ACCEPT_ENCODING,
        ...headers,
        ...(body ? { 'content-length': String(body.length) } : {}),
      };
      req = (spec.http2 ? overHttp2 : overHttp1)(spec.url, spec.method, all, body, whenAnswered);
      req.on('error', fail);
      req.on('close', () => {
        if (!res) fail(new Error('closed before a response came'));
      });
    } catch (err) {
      fail(err);
    }
  });
}
