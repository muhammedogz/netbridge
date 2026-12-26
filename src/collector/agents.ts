/**
 * What agents send: the small programs that capture calls in languages other
 * than JavaScript (see docs/agents.md). An agent reports the bare facts of a
 * call as they happen. What takes work is done in here, once for all of them:
 * hiding secrets, decompressing, taking times, and finding out which calls
 * belong to a request.
 */
import { asRequestBody, asResponseBody, readBody } from '../bodies';
import type { CapturedBody } from '../bodies';
import { BodyCollector, ChunkTimeline, MessageCollector, asTrailers, sanitizeHeaders, withoutCredentials } from '../capture/shared';
import { unknownAsJson } from '../grpc';
import type { GrpcOutcome } from '../grpc';
import { AFTER_RESPONSE_GRACE_MS } from '../limits';
import { pathFrom } from '../paths';
import { Types } from '../protobuf';
import { tokensInHeaders } from '../protocol';
import type { CodeLine, MockAction, NetbridgeEvent } from '../protocol';

type Headers = Record<string, string[]>;

/**
 * One line from an agent. `headers`, `body` and `size` are the request's in the
 * phases `start` and `request`, and the response's in all others.
 */
interface AgentMessage {
  id: string;
  phase: 'start' | 'request' | 'response' | 'body' | 'end' | 'error';
  /** When it happened, in ms since 1970. */
  ts: number;
  headers?: [name: string, value: string][];
  /** The next piece of the body, in base64. For gRPC that is one message. */
  body?: string;
  /** Bytes in that piece, if there were more than `body` has. */
  size?: number;
  /** The full name of the message's type. */
  type?: string;

  // What a call starts with.
  pid?: number;
  source?: 'http' | 'grpc' | 'inbound';
  method?: string;
  url?: string;
  /** The inbound request that was being handled. */
  parentId?: string;
  /** With the full paths of the files. */
  stack?: CodeLine[];
  mocked?: string;
  mockAction?: MockAction;
  /** That it goes over HTTP/2. A call may tell that with the response. For gRPC it goes without saying. */
  http2?: boolean;
  /** Whether this side of a gRPC call has a stream of messages, and not just one. */
  requestStream?: boolean;
  responseStream?: boolean;

  // What the response starts with.
  status?: number;
  statusText?: string;
  /** The body comes without the content-encoding that the headers name. */
  decoded?: boolean;

  // How it ends.
  cancelled?: boolean;
  error?: string;
  grpc?: GrpcOutcome;
  trailers?: [name: string, value: string][];
}

const isPair = (value: unknown) => Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === 'string');
const isLine = (value: any) => typeof value?.file === 'string' && typeof (value.line ?? 0) === 'number' && typeof (value.name ?? '') === 'string';
const isOutcome = (value: any) => Number.isInteger(value?.code) && typeof (value.message ?? '') === 'string';
const listOf = (isOne: (value: unknown) => boolean) => (value: unknown) => Array.isArray(value) && value.every(isOne);

/** What the fields of a message have to be. */
const FIELDS: Record<keyof AgentMessage, string | ((value: unknown) => boolean)> = {
  id: 'string',
  phase: 'string',
  ts: Number.isFinite,
  headers: listOf(isPair),
  body: 'string',
  size: 'number',
  type: 'string',
  pid: 'number',
  source: 'string',
  method: 'string',
  url: 'string',
  parentId: 'string',
  stack: listOf(isLine),
  mocked: 'string',
  mockAction: 'string',
  http2: 'boolean',
  requestStream: 'boolean',
  responseStream: 'boolean',
  status: 'number',
  statusText: 'string',
  decoded: 'boolean',
  cancelled: 'boolean',
  error: 'string',
  grpc: isOutcome,
  trailers: listOf(isPair),
};

/** The message in a line, unless it makes no sense. A mistake in an agent must not take the collector down. */
function messageIn(raw: unknown): AgentMessage | undefined {
  const message = raw as AgentMessage | null;
  if (typeof message !== 'object' || !message?.id || !message.phase || message.ts === undefined) return undefined;
  for (const [field, is] of Object.entries(FIELDS)) {
    const value = message[field as keyof AgentMessage];
    if (value === null) delete message[field as keyof AgentMessage];
    else if (value !== undefined && !(typeof is === 'function' ? is(value) : typeof value === is)) {
      if (process.env.NETBRIDGE_DEBUG) console.error(`[netbridge] left out a message of an agent: its ${field} is ${JSON.stringify(value)}`);
      return undefined;
    }
  }
  return message;
}

/** The .proto files that the messages of gRPC are described in, as protoc has compiled them. */
function isTypes(raw: any): raw is { kind: 'types'; files: string[] } {
  return raw?.kind === 'types' && Array.isArray(raw.files) && raw.files.every((file: unknown) => typeof file === 'string');
}

/** A request body that is still on its way is shown after this long, and a response after that. */
const SHOW_REQUEST_MS = 100;
const SHOW_RESPONSE_MS = 500;

/** Headers by their name in lower case, each with all of its values. */
function byName(headers: AgentMessage['headers']): Headers {
  const out: Headers = Object.create(null);
  for (const [name, value] of headers ?? []) (out[name.toLowerCase()] ??= []).push(value);
  return out;
}

const first = (headers: Headers, name: string) => headers[name]?.[0] ?? '';

/** The body of a request or of a response, put together from its pieces. */
interface Body {
  /** Take in the piece that a message has. Returns how many bytes that is. */
  take(message: AgentMessage): number;
  read(encoding: string, contentType: string): CapturedBody;
}

class Bytes implements Body {
  private readonly body = new BodyCollector();

  take({ body = '', size = 0 }: AgentMessage): number {
    const bytes = Buffer.from(body, 'base64');
    this.body.push(bytes);
    if (size > bytes.length) this.body.skip(size - bytes.length);
    return Math.max(size, bytes.length);
  }

  read(encoding: string, contentType: string): CapturedBody {
    return readBody(this.body.raw(encoding, contentType));
  }
}

/** In gRPC each piece is a message of its own. The agent sends it as it is on the wire, and in here it becomes JSON. */
class Messages implements Body {
  private readonly body: MessageCollector;

  constructor(
    private readonly types: Types,
    isStream = false
  ) {
    this.body = new MessageCollector(isStream);
  }

  take({ body, size = 0, type = '' }: AgentMessage): number {
    const bytes = Buffer.from(body ?? '', 'base64');
    const isCut = size > bytes.length;
    // An empty message is one too.
    if (body !== undefined) {
      this.body.add(bytes.length, () => {
        const message = this.types.message(bytes, type, isCut);
        return message === undefined ? unknownAsJson(bytes, isCut) : JSON.stringify(message);
      });
    }
    if (isCut) this.body.skip(size - bytes.length);
    return Math.max(size, bytes.length);
  }

  read(): CapturedBody {
    return readBody(this.body.raw());
  }
}

/** One call, put together from what is told of it. */
class Call {
  private base: Pick<NetbridgeEvent, 'id' | 'pid' | 'source' | 'method' | 'url' | 'http2'>;
  private readonly start: number;
  private readonly sent: Body;
  private readonly received: Body;
  private readonly timeline: ChunkTimeline;
  private request: Partial<NetbridgeEvent>;
  private response: Partial<NetbridgeEvent> = {};
  private requestType = '';
  private readBody = () => this.received.read('', '');
  /** Which side has something new since the last event. */
  private news = { request: false, response: false };
  private timer: NodeJS.Timeout | undefined;

  constructor(
    message: AgentMessage,
    parentId: string | undefined,
    cwd: string,
    types: Types,
    private readonly emit: (event: NetbridgeEvent) => void
  ) {
    const { id, pid = 0, source = 'http', method = 'GET', stack, mocked, mockAction } = message;
    const isRpc = source === 'grpc';
    this.sent = isRpc ? new Messages(types, message.requestStream) : new Bytes();
    this.received = isRpc ? new Messages(types, message.responseStream) : new Bytes();
    this.base = { id, pid, source, method: method.toUpperCase(), url: '', http2: message.http2 || undefined };
    this.start = Math.round(message.ts);
    this.timeline = new ChunkTimeline(this.start);
    this.request = { parentId, mocked, mockAction, stack: stack?.map((line) => ({ ...line, file: pathFrom(cwd, line.file) })) };
    this.asked(message);
    this.show();
  }

  /** There is more to the request. */
  asked(message: AgentMessage): void {
    this.news.request = true;
    if (message.url) this.base.url = withoutCredentials(message.url);
    this.sent.take(message);
    if (!message.headers) return;
    const headers = byName(message.headers);
    this.requestType = first(headers, 'content-type');
    this.request.reqHeaders = sanitizeHeaders(headers);
    this.request.reqTokens = tokensInHeaders(headers);
  }

  /** There is more to the response. */
  answered(message: AgentMessage): void {
    this.news.response = true;
    const { status, statusText, headers: given, decoded, http2, ts } = message;
    if (http2) this.base.http2 = true;
    if (status !== undefined) {
      this.response = { status, statusText, ttfbMs: this.since(ts) };
    }
    if (given) {
      const headers = byName(given);
      this.response.resHeaders = sanitizeHeaders(headers);
      const encoding = decoded ? '' : first(headers, 'content-encoding');
      this.readBody = () => this.received.read(encoding, first(headers, 'content-type'));
    }
    this.timeline.add(this.received.take(message), Math.round(ts));
  }

  ended({ phase, ts, cancelled, error, grpc, trailers }: AgentMessage): void {
    // An answer of gRPC that is only an error may come without headers. HTTP says that all is well, as ever.
    if (grpc && phase === 'end') this.response.status ??= 200;
    this.tell({
      grpc,
      resTrailers: asTrailers(byName(trailers)),
      phase: phase === 'error' ? 'error' : 'end',
      ts: Math.round(ts),
      durationMs: this.since(ts),
      cancelled,
      error: error && withoutCredentials(error),
    });
  }

  /** Send what is new, now or a while from now. */
  show(later = 0): void {
    if (later > 0) {
      this.timer ??= setTimeout(() => this.show(), later);
      this.timer.unref();
    } else if (this.news.request || this.news.response) {
      // The time of a call that is still open is the one it started at.
      this.tell({ phase: this.news.response ? 'response' : 'start', ts: this.start });
    }
  }

  private tell(event: Pick<NetbridgeEvent, 'phase' | 'ts'> & Partial<NetbridgeEvent>): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { request, response } = this.news;
    this.news = { request: false, response: false };
    this.emit({
      ...this.base,
      ...(request ? { ...this.request, ...asRequestBody(this.sent.read('', this.requestType)) } : {}),
      ...(response ? { ...this.response, ...asResponseBody(this.readBody()), ...this.timeline.fields() } : {}),
      ...event,
    });
  }

  private since(ts: number): number {
    return Math.max(0, Math.round(ts) - this.start);
  }
}

/** A request the app's server got. Most make no call: they are kept back until they do. */
interface Inbound {
  id: string;
  held: NetbridgeEvent[] | undefined;
  /** When the response was sent, then when the last call after it was made. */
  idleSince?: number;
}

/** Reads what one process has to tell. */
export class AgentReader {
  private readonly calls = new Map<string, Call>();
  private readonly requests = new Map<string, Inbound>();
  /** Those answered, the one that was used last at the end. */
  private readonly over = new Set<Inbound>();
  /** What the messages of gRPC are made of. */
  private readonly types = new Types();

  constructor(
    private readonly emit: (event: NetbridgeEvent) => void,
    /** Where netbridge was started. */
    private readonly cwd: string
  ) {}

  read(raw: unknown): void {
    if (isTypes(raw)) {
      for (const file of raw.files) this.types.addFile(Buffer.from(file, 'base64'));
      return;
    }
    const message = messageIn(raw);
    if (!message) return;
    if (message.phase === 'start') {
      this.start(message);
      return;
    }
    const call = this.calls.get(message.id);
    if (!call) return;
    switch (message.phase) {
      case 'request':
        call.asked(message);
        call.show(SHOW_REQUEST_MS);
        break;
      case 'response':
        call.answered(message);
        call.show();
        break;
      case 'body':
        call.answered(message);
        call.show(SHOW_RESPONSE_MS);
        break;
      case 'end':
      case 'error':
        call.answered(message);
        call.ended(message);
        this.calls.delete(message.id);
        this.used(this.requests.get(message.id), message.ts);
    }
  }

  /** The process is gone. Show all that it told. */
  close(): void {
    for (const call of this.calls.values()) call.show();
  }

  private start(message: AgentMessage): void {
    const { id, source, ts, parentId } = message;
    if (source === 'inbound') {
      this.forget(ts);
      const request: Inbound = { id, held: [] };
      this.requests.set(id, request);
      const emit = (event: NetbridgeEvent) => {
        if (request.held) request.held.push(event);
        else this.emit(event);
      };
      this.calls.set(id, new Call(message, undefined, this.cwd, this.types, emit));
    } else {
      this.calls.set(id, new Call(message, this.parentOf(parentId, ts), this.cwd, this.types, this.emit));
    }
  }

  /** The request a call belongs to, which is worth showing from now on. */
  private parentOf(id: string | undefined, ts: number): string | undefined {
    const request = id === undefined ? undefined : this.requests.get(id);
    if (!request) return undefined;
    if (request.idleSince !== undefined) {
      if (ts - request.idleSince > AFTER_RESPONSE_GRACE_MS) return undefined;
      this.used(request, ts);
    }
    for (const event of request.held ?? []) this.emit(event);
    request.held = undefined;
    return id;
  }

  private used(request: Inbound | undefined, ts: number): void {
    if (!request) return;
    request.idleSince = ts;
    this.over.delete(request);
    this.over.add(request);
  }

  /** Forget the requests that no call can belong to anymore. */
  private forget(ts: number): void {
    for (const request of this.over) {
      if (ts - request.idleSince! <= AFTER_RESPONSE_GRACE_MS) return;
      this.over.delete(request);
      this.requests.delete(request.id);
    }
  }
}
