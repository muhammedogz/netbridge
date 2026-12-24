/**
 * gRPC calls through @grpc/grpc-js, the client that all others for Node are
 * built on. Over HTTP/2 a message is a row of numbered fields. In here it is
 * what the app has: an object with names. A call that never gets a connection
 * is seen in here only.
 *
 * Each call goes through one function of that package. It gets what turns the
 * messages into bytes and back, and the channel to send them over. Both are
 * replaced by ones that also tell what they do.
 */
import { readMessages } from '../grpc';
import type { GrpcOutcome } from '../grpc';
import { tokensInHeaders } from '../protocol';
import { Call } from './call';
import { callSite } from './callsite';
import { asJson } from './json';
import { MessageCollector, asRequestBody, asResponseBody, asTrailers, sanitizeHeaders } from './shared';

/** The parts of @grpc/grpc-js that matter here, the same ones since version 1.0. */
interface Metadata {
  toHttp2Headers(): Record<string, string | string[] | undefined>;
}
interface Status {
  code: number;
  details: string;
  metadata?: Metadata;
}
interface Listener {
  onReceiveMetadata(metadata: Metadata): void;
  onReceiveMessage(message: Buffer): void;
  onReceiveStatus(status: Status): void;
}
interface BaseCall {
  start(metadata: Metadata, listener: Listener): void;
  sendMessageWithContext(context: object, message: Buffer): void;
  halfClose(): void;
  cancelWithStatus(code: number, details: string): void;
}
interface Channel {
  createCall(path: string, ...rest: unknown[]): BaseCall;
  getTarget(): string;
  /** In here, or on the channel itself in older versions. */
  internalChannel?: { credentials?: { _isSecure?(): boolean } };
  credentials?: { _isSecure?(): boolean };
}
interface MethodDefinition {
  path: string;
  requestStream: boolean;
  responseStream: boolean;
  requestSerialize(this: unknown, value: unknown): Buffer;
  responseDeserialize(this: unknown, bytes: Buffer): unknown;
}
type GetInterceptingCall = (this: unknown, interceptors: unknown, method: MethodDefinition, options: unknown, channel: Channel) => unknown;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const PROTOBUF = { 'content-type': 'application/protobuf' };

/** A message as JSON, or the first `room` characters of that. `value` is what the app has of it. */
function toJson(value: unknown, bytes: Buffer, room: number): string {
  try {
    // An app that passes calls on may have no more than the bytes.
    if (value instanceof Uint8Array) return readMessages({ headers: PROTOBUF, body: bytes.toString('base64'), encoding: 'base64' }) ?? '""';
    // The classes that protoc generates keep their fields to themselves.
    const { toObject } = value as { toObject?: () => unknown };
    return asJson(typeof toObject === 'function' ? toObject.call(value) : value, room);
  } catch {
    return '"(could not be read)"';
  }
}

/** What becomes of the messages of one call, between the app's objects and the bytes. */
class Messages {
  /** The objects that were turned into bytes. */
  readonly written = new WeakMap<Buffer, unknown>();
  /** Who is to be told of the object that bytes are turned into, before the app gets it and may change it. */
  readonly awaited = new WeakMap<Buffer, (value: unknown) => void>();
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/** The url that a call has over HTTP/2. */
function urlOf(channel: Channel, path: string): string {
  const secure = (channel.internalChannel ?? channel).credentials?._isSecure?.() ?? false;
  const scheme = secure ? 'https' : 'http';
  // dns:shop:50051, dns://8.8.8.8/shop:50051, ipv4:10.0.0.1:50051, unix:/run/shop.sock, shop:50051
  const [, kind, rest] = /^(?:(dns|ipv[46]|unix|\w[\w+.-]*(?=:\/\/)):)?(.*)$/s.exec(channel.getTarget())!;
  if (kind === 'unix') return `${scheme}://unix:${rest.replace(/^\/\/(?=\/)/, '')}:${path}`;
  const host = rest.replace(/^\/\/[^/]*\//, '');
  return `${scheme}://${host.replace(secure ? /:443$/ : /:80$/, '')}${path}`;
}

const headersOf = (metadata: Metadata | undefined) => metadata?.toHttp2Headers() ?? {};

/** The object that all methods of `target` are called on, but for the ones given here. */
function withOwn<T extends object>(target: T, own: Partial<T>): T {
  return new Proxy(target, {
    get(_, key) {
      const value = (own as any)[key] ?? (target as any)[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The code of a call that the client let go of. */
const CANCELLED = 1;

/** How many calls are open for each path. */
const open = new Map<string, number>();
const count = (path: string, by: 1 | -1) => open.set(path, (open.get(path) ?? 0) + by);

/**
 * Whether a request over HTTP/2 belongs to a call that is told of from here,
 * and isn't to be shown once more. grpc-js puts its name in each of them.
 */
export function isToldOf(headers: Record<string, unknown>): boolean {
  return /\bgrpc-node-js\//.test(String(headers['user-agent'])) && (open.get(String(headers[':path'])) ?? 0) > 0;
}

/** What the app sends in one call and gets back, told to the collector. */
function watch(inner: BaseCall, method: MethodDefinition, url: string, stack: ReturnType<typeof callSite>, messages: Messages): BaseCall {
  const sent = new MessageCollector(method.requestStream);
  const received = new MessageCollector(method.responseStream);
  /** Not here before the call goes out: an interceptor may have the answer itself. */
  let call: Call | undefined;
  let isOpen = false;
  /** The app itself let go of it. */
  let byApp = false;

  const begin = (metadata: Metadata) => {
    // What grpc-js itself adds to them is not in here yet.
    const reqHeaders = { 'content-type': 'application/grpc', ...headersOf(metadata) };
    call = new Call({ source: 'grpc', method: 'POST', url }, {
      request: () => ({ reqHeaders: sanitizeHeaders(reqHeaders), reqTokens: tokensInHeaders(reqHeaders), ...asRequestBody(sent.read()) }),
      response: () => asResponseBody(received.read()),
    }, stack);
    count(method.path, 1);
    isOpen = true;
  };
  const over = ({ code, details, metadata }: Status) => {
    if (isOpen) count(method.path, -1);
    isOpen = false;
    const trailers = headersOf(metadata);
    const grpc: GrpcOutcome = details && !(code === 0 && details === 'OK') ? { code, message: details } : { code };
    // An answer that is only an error has its headers in the trailers. An
    // error without any was made up on this side: no connection, no time left.
    const answered = call?.hasStatus || trailers['content-type'] !== undefined;
    call?.answer({ ...(answered && { status: 200 }), resTrailers: asTrailers(trailers), grpc });
    call?.end(answered ? { phase: 'end', ...(byApp && { cancelled: true }) } : { phase: 'error', error: details });
  };

  return withOwn(inner, {
    start(metadata, listener) {
      quietly(() => begin(metadata));
      inner.start(metadata, {
        onReceiveMetadata: (answer) => {
          quietly(() => call?.answer({ status: 200, resHeaders: sanitizeHeaders(headersOf(answer)) }));
          listener.onReceiveMetadata(answer);
        },
        onReceiveMessage: (bytes) => {
          quietly(() =>
            messages.awaited.set(bytes, (value) => {
              received.add(bytes.length, (room) => toJson(value, bytes, room));
              call?.got(bytes.length);
            })
          );
          listener.onReceiveMessage(bytes);
        },
        onReceiveStatus: (status) => {
          quietly(() => over(status));
          listener.onReceiveStatus(status);
        },
      });
    },
    sendMessageWithContext(context, bytes) {
      quietly(() => {
        const value = messages.written.get(bytes) ?? bytes;
        sent.add(bytes.length, (room) => toJson(value, bytes, room));
        call?.sent();
      });
      inner.sendMessageWithContext(context, bytes);
    },
    halfClose() {
      quietly(() => call?.sent(true));
      inner.halfClose();
    },
    cancelWithStatus(code, details) {
      // grpc-js does so too, with another code, for a message that it can't write or read.
      byApp ||= code === CANCELLED;
      inner.cancelWithStatus(code, details);
    },
  });
}

function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    /* never break the host app */
  }
}

/** The method and the channel for one call of the app's, which may take several tries: an interceptor can repeat it. */
function watched(method: MethodDefinition, channel: Channel): [MethodDefinition, Channel] {
  const stack = callSite();
  const url = urlOf(channel, method.path);
  const messages = new Messages();
  return [
    {
      ...method,
      requestSerialize(value) {
        const bytes = method.requestSerialize.call(this, value);
        quietly(() => messages.written.set(bytes, value));
        return bytes;
      },
      responseDeserialize(bytes) {
        let value: unknown = bytes;
        try {
          value = method.responseDeserialize.call(this, bytes);
          return value;
        } finally {
          quietly(() => messages.awaited.get(bytes)?.(value));
        }
      },
    },
    withOwn(channel, {
      createCall(...args) {
        const inner = channel.createCall(...args);
        try {
          return watch(inner, method, url, stack, messages);
        } catch {
          return inner; // never break the host app
        }
      },
    }),
  ];
}

const NAME = 'getInterceptingCall';

/** Whether it is that function of grpc-js, whatever a bundler made of it, and none that a test has in its place. */
const isTheOne = (value: unknown): value is GetInterceptingCall =>
  typeof value === 'function' && Function.prototype.toString.call(value).includes('clientInterceptorProviders');

function wrap(original: GetInterceptingCall): GetInterceptingCall {
  return function (this: unknown, interceptors, method, options, channel) {
    let target: [MethodDefinition, Channel] = [method, channel];
    quietly(() => {
      // A version to come may have others.
      const areKnown = [method.requestSerialize, method.responseDeserialize, channel.createCall].every((part) => typeof part === 'function');
      if (areKnown) target = watched(method, channel);
    });
    return original.call(this, interceptors, target[0], options, target[1]);
  };
}

/**
 * The package has `exports.getInterceptingCall = …` in it. A bundler, such as
 * the one of Next.js, leaves that as it is, while the package has no file of
 * its own anymore. So this waits for the assignment: a setter that every
 * object inherits gets to see it. For all others it does what an assignment
 * does without it.
 */
export function patchGrpc(): void {
  const waiting: PropertyDescriptor = {
    configurable: true,
    get: () => undefined,
    set(this: object, value: unknown) {
      const own: PropertyDescriptor =
        // Some versions first set all of their exports to undefined.
        value === undefined ? waiting : { value: isTheOne(value) ? wrap(value) : value, configurable: true, writable: true };
      Object.defineProperty(this, NAME, { ...own, enumerable: true });
    },
  };
  quietly(() => Object.defineProperty(Object.prototype, NAME, waiting));
}
