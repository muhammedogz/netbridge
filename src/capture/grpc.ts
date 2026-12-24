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
import { BodyCollector, type CapturedBody, asRequestBody, asResponseBody, asTrailers, config, sanitizeHeaders } from './shared';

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
// Messages as JSON
// ---------------------------------------------------------------------------

/** What JSON has no form for, the way protobuf writes it there: bytes in base64, long numbers as text. */
function inJson(this: Record<string, unknown>, key: string, value: unknown): unknown {
  // As it was before a toJSON() of its own.
  const given = this[key];
  if (given instanceof Uint8Array) return Buffer.from(given.buffer, given.byteOffset, given.byteLength).toString('base64');
  if (typeof value === 'bigint') return String(value);
  if (given instanceof Map) return Object.fromEntries(given);
  // `Long`, the class for them in protobuf.js.
  if (given && typeof given === 'object' && 'low' in given && 'high' in given && 'unsigned' in given) return String(given);
  return value;
}

const PROTOBUF = { 'content-type': 'application/protobuf' };

function toJson(value: unknown, bytes: Buffer): string {
  try {
    // An app that passes calls on may have no more than the bytes.
    if (value instanceof Uint8Array) return readMessages({ headers: PROTOBUF, body: bytes.toString('base64'), encoding: 'base64' }) ?? '""';
    // The classes that protoc generates keep their fields to themselves.
    const { toObject } = value as { toObject?: () => unknown };
    return JSON.stringify(typeof toObject === 'function' ? toObject.call(value) : value, inJson) ?? 'null';
  } catch {
    return '"(could not be read)"';
  }
}

/** The messages of one side: one, or a list when the method has a stream there. */
class Messages {
  private readonly body = new BodyCollector();
  private count = 0;

  constructor(private readonly stream: boolean) {}

  add(value: unknown, bytes: Buffer): void {
    // What wouldn't be kept is only counted.
    if (this.body.total > config.bodyLimit) this.body.skip(bytes.length);
    else this.body.push((this.count === 0 ? (this.stream ? '[' : '') : ',') + toJson(value, bytes));
    this.count++;
  }

  read(): CapturedBody {
    const read = this.body.read();
    return this.stream && read.body !== undefined && !read.truncated ? { ...read, body: `${read.body}]` } : read;
  }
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
function watch(inner: BaseCall, method: MethodDefinition, url: string, stack: ReturnType<typeof callSite>, objects: WeakMap<Buffer, unknown>): BaseCall {
  const sent = new Messages(method.requestStream);
  const received = new Messages(method.responseStream);
  let reqHeaders: Record<string, unknown> = {};
  let isOpen = false;
  const call = new Call({ source: 'grpc', method: 'POST', url }, {
    request: () => ({ reqHeaders: sanitizeHeaders(reqHeaders), reqTokens: tokensInHeaders(reqHeaders), ...asRequestBody(sent.read()) }),
    response: () => asResponseBody(received.read()),
  }, stack);

  /** The app itself let go of it. */
  let byApp = false;
  const over = ({ code, details, metadata }: Status) => {
    if (isOpen) count(method.path, -1);
    isOpen = false;
    const trailers = headersOf(metadata);
    const grpc: GrpcOutcome = details && !(code === 0 && details === 'OK') ? { code, message: details } : { code };
    // An answer that is only an error has its headers in the trailers. An
    // error without any was made up on this side: no connection, no time left.
    const answered = call.hasStatus || trailers['content-type'] !== undefined;
    call.answer({ ...(answered && { status: 200 }), resTrailers: asTrailers(trailers), grpc });
    call.end(answered ? { phase: 'end', ...(byApp && { cancelled: true }) } : { phase: 'error', error: details });
  };

  return withOwn(inner, {
    start(metadata, listener) {
      try {
        // What grpc-js itself adds to them is not in here yet.
        reqHeaders = { 'content-type': 'application/grpc', ...headersOf(metadata) };
      } catch {
        /* never break the host app */
      }
      if (!isOpen) count(method.path, 1);
      isOpen = true;
      inner.start(metadata, {
        onReceiveMetadata: (answer) => {
          quietly(() => call.answer({ status: 200, resHeaders: sanitizeHeaders(headersOf(answer)) }));
          listener.onReceiveMetadata(answer);
        },
        onReceiveMessage: (bytes) => {
          // In there the app's object is made of it.
          listener.onReceiveMessage(bytes);
          quietly(() => {
            if (!bytes) return;
            received.add(objects.get(bytes) ?? bytes, bytes);
            call.got(bytes.length);
          });
        },
        onReceiveStatus: (status) => {
          quietly(() => over(status));
          listener.onReceiveStatus(status);
        },
      });
    },
    sendMessageWithContext(context, bytes) {
      quietly(() => {
        sent.add(objects.get(bytes) ?? bytes, bytes);
        call.sent();
      });
      inner.sendMessageWithContext(context, bytes);
    },
    halfClose() {
      quietly(() => call.sent(true));
      inner.halfClose();
    },
    cancelWithStatus(code, details) {
      byApp = true;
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
  /** The app's objects by their bytes. */
  const objects = new WeakMap<Buffer, unknown>();
  const note = (bytes: Buffer, value: unknown) => quietly(() => objects.set(bytes, value));
  return [
    {
      ...method,
      requestSerialize(value) {
        const bytes = method.requestSerialize.call(this, value);
        note(bytes, value);
        return bytes;
      },
      responseDeserialize(bytes) {
        const value = method.responseDeserialize.call(this, bytes);
        note(bytes, value);
        return value;
      },
    },
    withOwn(channel, {
      createCall(...args) {
        const inner = channel.createCall(...args);
        try {
          return watch(inner, method, url, stack, objects);
        } catch {
          return inner; // never break the host app
        }
      },
    }),
  ];
}

const NAME = 'getInterceptingCall';
const wrappers = new WeakSet<object>();

function wrap(original: GetInterceptingCall): GetInterceptingCall {
  const wrapper: GetInterceptingCall = function (this: unknown, interceptors, method, options, channel) {
    let target: [MethodDefinition, Channel] = [method, channel];
    try {
      // The package `grpc`, which came before this one, has such a function too, but for other arguments.
      if (typeof method.requestSerialize === 'function' && typeof channel.createCall === 'function') target = watched(method, channel);
    } catch {
      /* never break the host app */
    }
    return original.call(this, interceptors, target[0], options, target[1]);
  };
  wrappers.add(wrapper);
  return wrapper;
}

/**
 * The package has `exports.getInterceptingCall = …` in it. A bundler, such as
 * the one of Next.js, leaves that as it is, while the package has no file of
 * its own anymore. So this waits for the assignment: a setter that every
 * object inherits gets to see it.
 */
export function patchGrpc(): void {
  quietly(() =>
    Object.defineProperty(Object.prototype, NAME, {
      configurable: true,
      get: () => undefined,
      set(this: object, value: unknown) {
        // Some versions first set all of their exports to undefined.
        if (value === undefined) return;
        const own = typeof value === 'function' && !wrappers.has(value) ? wrap(value as GetInterceptingCall) : value;
        Object.defineProperty(this, NAME, { value: own, configurable: true, enumerable: true, writable: true });
      },
    })
  );
}
