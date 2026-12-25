/**
 * The part of netbridge that runs in a React Native or Expo app, on the phone.
 *
 * Metro runs under netbridge, and capture/metro.ts puts this script into the
 * development bundles that it serves: right before the app's own code, and
 * after React Native has set up its globals. It tells of the app's calls over
 * a WebSocket to Metro's server, and gets the mock rules from there.
 *
 * It runs on whatever engine the app has (Hermes of any age, JavaScriptCore)
 * and is not compiled by the app's Babel: no classes, no async functions, no
 * generators. The build makes one line of it, so that the lines of the bundle
 * stay where the source map has them.
 */
import { findMock, mockAction } from './matching';
import type { MockAction, MockRule } from './protocol';

/** What capture/metro.ts puts in here. */
interface Config {
  /** `http://10.0.2.2:8081/__netbridge/<token>/` */
  url: string;
  rules: MockRule[];
  /** The collector's port. */
  port: number;
  bodyLimit: number;
}
declare const __NETBRIDGE__: Config;
declare const __DEV__: boolean;

/** `text` is for what is a string already: to make base64 of it takes a phone a while. */
type Piece = { text?: string; body?: string; size?: number };
type Header = [name: string, value: string];
/** The name of the function, the line, the column, and the file if it isn't that of this script. */
export type PhoneFrame = [name: string, line: number, column: number, file?: string];

/** A message to Metro. What it says is what an agent says (see docs/agents.md), `n` is the number of the call. */
export type PhoneMessage = Piece & {
  n: number;
  phase: 'start' | 'request' | 'response' | 'body' | 'end' | 'error';
  ts: number;
  method?: string;
  url?: string;
  headers?: Header[];
  frames?: PhoneFrame[];
  mocked?: string;
  mockAction?: MockAction;
  status?: number;
  statusText?: string;
  cancelled?: boolean;
  error?: string;
};

type Fn = (this: any, ...args: any[]) => any;

function install({ url: home, rules: firstRules, port, bodyLimit }: Config): void {
  const globals = globalThis as Record<string, any>;
  const { WebSocket, setTimeout: later, clearTimeout: cancelLater } = globals;
  /** Read by connect(), which runs after they are set. */
  let ownPlace: PhoneFrame | undefined;
  let ownFile: string | undefined;
  const now = Date.now;
  /** `10.0.2.2:8081` */
  const server = home.split('/')[2];
  /** The parts of a url that Metro serves itself. The API routes of Expo are next to them, and those are the app's. */
  const METRO =
    /^\/(?:__netbridge\/|symbolicate$|status$|reload$|reset$|open-(?:stack-frame|url|debugger)$|message$|hot$|logs$|json(?:\/|$)|inspector\/|debugger-|assets\/|_expo\/|_flight\/)|\.(?:bundle|map|delta|assets)$/;

  // -------------------------------------------------------------------------
  // The connection
  // -------------------------------------------------------------------------

  let rules = firstRules;
  let socket: any;
  let isOpen = false;
  /** Messages for when the connection is up. */
  let waiting: string[] = [];
  /** Characters that Metro hasn't taken yet. Past the first limit bodies are left out, past the second all is. */
  let unsent = 0;
  const FULL = 4 * 1024 * 1024 + 2 * bodyLimit;
  const OVERFULL = FULL + 1024 * 1024;
  let failures = 0;
  let nextTry = 0;

  function connect(): void {
    // The time on the phone, for Metro to compare with its own.
    const s = (socket = new WebSocket(`${home.replace(/^http/, 'ws')}calls?now=${now()}&bundle=${encodeURIComponent(ownFile ?? '')}`));
    s.onopen = () => {
      isOpen = true;
      failures = 0;
      quietly(() => {
        for (const text of waiting.splice(0)) s.send(text);
      });
    };
    s.onmessage = ({ data }: { data: unknown }) => {
      try {
        const { took, rules: news } = JSON.parse(String(data));
        if (took) unsent = Math.max(0, unsent - took);
        if (news) rules = news;
      } catch {
        /* not for us */
      }
    };
    s.onerror = () => {};
    s.onclose = () => {
      if (socket !== s) return;
      // Metro is gone, or it runs without netbridge now: the calls go to the real backend.
      socket = undefined;
      isOpen = false;
      rules = [];
      waiting = [];
      unsent = 0;
      // Tried again with one of the next calls: a phone that sleeps closes connections.
      nextTry = now() + Math.min(60_000, 1000 * 2 ** failures++);
    };
  }

  function tell(message: PhoneMessage): void {
    try {
      if (!socket) {
        if (now() < nextTry) return;
        connect();
      }
      if (unsent > OVERFULL) return;
      if (unsent > FULL) {
        message.size ||= (message.text ?? message.body ?? '').length;
        message.text = message.body = undefined;
      }
      const text = JSON.stringify(message);
      unsent += text.length;
      if (isOpen) socket.send(text);
      else waiting.push(text);
    } catch {
      /* never break the app */
    }
  }

  // -------------------------------------------------------------------------
  // Bodies
  // -------------------------------------------------------------------------

  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function base64(bytes: Uint8Array, length: number): string {
    const parts: string[] = [];
    let part = '';
    for (let i = 0; i < length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < length ? bytes[i + 1] : 0;
      const c = i + 2 < length ? bytes[i + 2] : 0;
      part += LETTERS[a >> 2] + LETTERS[((a & 3) << 4) | (b >> 4)];
      part += (i + 1 < length ? LETTERS[((b & 15) << 2) | (c >> 6)] : '=') + (i + 2 < length ? LETTERS[c & 63] : '=');
      if (part.length > 4096) {
        parts.push(part);
        part = '';
      }
    }
    return parts.join('') + part;
  }

  function ofText(text: string, room = bodyLimit): Piece {
    return text.length > room ? { text: text.slice(0, room), size: text.length } : { text };
  }

  function ofBytes(data: ArrayBuffer | ArrayBufferView): Piece {
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    const { length } = bytes;
    return { body: base64(bytes, Math.min(length, bodyLimit)), size: length > bodyLimit ? length : undefined };
  }

  function ofBase64(text: string): Piece {
    const room = Math.ceil(bodyLimit / 3) * 4;
    return text.length > room ? { body: text.slice(0, room), size: Math.floor((text.length * 3) / 4) } : { body: text };
  }

  /** What there is of a form before the phone makes a body of it. */
  function ofForm(parts: [name: string, value: any][]): Piece {
    const lines = parts.map(([name, value]) => {
      const isFile = value && typeof value === 'object';
      const file = isFile ? `; filename=${JSON.stringify(value.name ?? 'file')}` : '';
      return `Content-Disposition: form-data; name=${JSON.stringify(name)}${file}\r\n\r\n${isFile ? `(${value.uri ?? 'a file'})` : value}\r\n`;
    });
    return ofText(lines.join('\r\n'));
  }

  const isBlob = (data: any) => typeof data?.size === 'number' && typeof data.slice === 'function' && typeof data.data === 'object';
  /** A blob can't be read in part: a slice of it takes the whole along when it is freed, up to React Native 0.72. */
  const BLOB_LIMIT = Math.max(1024 * 1024, bodyLimit);

  function readBlob(blob: any, done: (piece: Piece) => void): void {
    const { size } = blob;
    if (size === 0 || size > BLOB_LIMIT) {
      done(size === 0 ? {} : { body: '', size });
      return;
    }
    const reader = new globals.FileReader();
    // It has to have the blob until it is done, and in older versions of React Native it doesn't.
    reader.onloadend = () => {
      const url = typeof reader.result === 'string' ? reader.result : '';
      done(blob && url ? ofBase64(url.slice(url.indexOf(',') + 1)) : { body: '', size });
    };
    reader.readAsDataURL(blob);
  }

  // -------------------------------------------------------------------------
  // Calls
  // -------------------------------------------------------------------------

  const FRAME = /^\s*at (?:(.*?) \()?(?:address at )?(.*?):(\d+):(\d+)\)?$|^(.*?)@(.*?):(\d+):(\d+)$/;

  function framesOf(stack: unknown): PhoneFrame[] {
    const out: PhoneFrame[] = [];
    for (const line of String(stack).split('\n').slice(0, 60)) {
      const m = FRAME.exec(line);
      if (m) out.push([(m[1] ?? m[5] ?? '').slice(0, 200), Number(m[3] ?? m[7]), Number(m[4] ?? m[8]), m[2] ?? m[6]]);
    }
    return out;
  }

  [ownPlace] = framesOf(new Error().stack);
  ownFile = ownPlace?.[3];

  /** The lines that led to here. Those of this script are left out: it is a line of its own in the bundle. */
  function takeFrames(): PhoneFrame[] {
    const out: PhoneFrame[] = [];
    for (const frame of framesOf(new Error().stack)) {
      if (frame[3] === ownFile) {
        if (frame[1] === ownPlace![1]) continue;
        frame.length = 3;
      } else if (!/\.bundle\b/.test(frame[3]!)) continue;
      if (out.push(frame) === 40) break;
    }
    return out;
  }

  let count = 0;

  interface Call {
    tell(phase: PhoneMessage['phase'], more?: Omit<Partial<PhoneMessage>, 'n' | 'phase'>): void;
    rule?: MockRule;
    startedAt: number;
    /** When the app had the status and the headers. */
    answeredAt?: number;
    isOver?: boolean;
  }

  /** Undefined for a call that isn't the app's. */
  function newCall(method: string, url: string, headers: Header[], body: unknown, frames?: PhoneFrame[]): Call | undefined {
    const [, , host, path = ''] = /^(https?):\/\/(?:[^/?#]*@)?([^/?#]+)([^?#]*)/i.exec(url) ?? [];
    if (!host || (host === server && METRO.test(path))) return undefined;
    if (new RegExp(`^(?:localhost|127\\.0\\.0\\.1|10\\.0\\.2\\.2|${server.replace(/:\d+$/, '').replace(/[^\w-]/g, '\\$&')}):${port}$`).test(host)) return undefined;
    const n = ++count;
    const rule = findMock(rules, method, url);
    const startedAt = now();
    const call: Call = {
      rule,
      startedAt,
      tell(phase, more) {
        if (call.isOver) return;
        if (phase === 'response') call.answeredAt = now();
        if (phase === 'end' || phase === 'error') call.isOver = true;
        tell({ n, phase, ...more, ts: more?.ts ?? now() });
      },
    };
    let piece: Piece = {};
    try {
      if (typeof body === 'string') piece = ofText(body);
      else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) piece = ofBytes(body);
      else if (Array.isArray((body as any)?._parts)) piece = ofForm((body as any)._parts);
      else if (typeof (body as any)?.uri === 'string') piece = ofText(`(${(body as any).uri})`);
      else if (isBlob(body)) readBlob(body, (read) => call.tell('request', read));
    } catch {
      /* a body that can't be read */
    }
    call.tell('start', {
      ts: startedAt,
      method,
      url,
      headers,
      frames: [...(frames ?? takeFrames()), ...framesOfAxios(method, url)],
      mocked: rule?.id,
      mockAction: rule && mockAction(rule),
      ...piece,
    });
    return call;
  }

  /** Where a call goes that a rule answers. Metro asks the collector. */
  const mockUrl = ({ id }: MockRule) => `${home}mock/${encodeURIComponent(id)}`;
  const isAnswered = (rule: MockRule | undefined) => rule !== undefined && mockAction(rule) !== 'delay';
  const pairs = (headers: object | null | undefined): Header[] => Object.keys(headers ?? {}).map((name) => [name, String((headers as any)[name])]);

  /** Put a function around one of an object's. False when it can't be done. */
  function wrap(object: any, name: string, around: (original: Fn) => Fn): boolean {
    const original = object[name];
    const wrapper = around(original);
    try {
      Object.defineProperty(wrapper, 'name', { value: original.name, configurable: true });
      Object.defineProperty(wrapper, 'length', { value: original.length, configurable: true });
      object[name] = wrapper;
    } catch {
      /* it is frozen */
    }
    return object[name] === wrapper;
  }

  /** What netbridge does along the way must not fail the app. */
  function quietly<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // XMLHttpRequest: React Native's fetch, axios and most others
  // -------------------------------------------------------------------------

  interface Request extends Call {
    url: string;
    /** What came from the network while a rule holds it back. */
    held?: (() => void)[];
    /** Told of the body piece by piece, as it came. */
    isStream?: boolean;
    body?: Piece;
    timers: unknown[];
  }

  const requests = new WeakMap<object, Request>();

  function watchRequests({ prototype }: { prototype: any }): void {
    // Native code tells through these four. A React Native without them is one this can't watch.
    const TOLD = ['__didReceiveResponse', '__didReceiveData', '__didReceiveIncrementalData', '__didCompleteResponse'];
    if (!['send', 'abort', ...TOLD].every((name) => typeof prototype[name] === 'function')) return;

    wrap(prototype, 'send', (send) => function (this: any, ...args: any[]) {
      const { _url: url, _method: method, _headers: headers } = this;
      const call = quietly(() => {
        // Otherwise it is about to throw.
        if (this.readyState !== 1 || this._sent || typeof url !== 'string' || typeof method !== 'string') return undefined;
        const made = newCall(method, url, pairs(headers), args[0]) as Request | undefined;
        if (!made) return undefined;
        made.url = url;
        made.timers = [];
        requests.set(this, made);
        return made;
      });
      if (!call) return send.apply(this, args);
      const { rule } = call;
      if (rule && mockAction(rule) === 'delay' && rule.delayMs) quietly(() => hold(this, call, rule.delayMs!));
      try {
        if (!isAnswered(rule)) return send.apply(this, args);
        this._url = mockUrl(rule!);
        this._method = method === 'HEAD' ? 'HEAD' : 'GET';
        this._headers = {};
        return send.call(this, null);
      } catch (err) {
        call.tell('error', { error: String(err) });
        throw err;
      } finally {
        if (isAnswered(rule)) {
          this._url = url;
          this._method = method;
          this._headers = headers;
        }
      }
    });

    /** Keep back what native code tells, for as long as the rule says, or until the app's own timeout. */
    function hold(xhr: any, call: Request, ms: number): void {
      call.held = [];
      const release = () => {
        const held = call.held ?? [];
        call.held = undefined;
        for (const go of held) go();
      };
      call.timers.push(later(release, ms));
      const { timeout } = xhr;
      if (!(timeout > 0 && timeout < ms)) return;
      const giveUp = () => {
        call.held = undefined;
        const id = xhr._requestId;
        if (requests.get(xhr) === call && id != null) xhr.__didCompleteResponse(id, 'timeout', true);
      };
      call.timers.push(later(giveUp, timeout));
    }

    const forget = (xhr: object, call: Request) => {
      if (requests.get(xhr) === call) requests.delete(xhr);
      for (const timer of call.timers) cancelLater(timer);
    };

    /** Around what native code calls. Before it `note` has a look, and can change what it is called with. */
    function listen(name: string, note: (xhr: any, call: Request, args: any[]) => undefined | false | (() => void)): void {
      wrap(prototype, name, (original) => function (this: any, ...args: any[]) {
        // They are told of every request there is.
        const call = quietly(() => (args[0] === this._requestId ? requests.get(this) : undefined));
        if (!call) return original.apply(this, args);
        if (call.held) {
          call.held.push(() => this[name](...args));
          return undefined;
        }
        const then = quietly(() => note(this, call, args));
        if (then === false) return undefined;
        const result = original.apply(this, args);
        if (then) quietly(then);
        return result;
      });
    }

    listen('__didReceiveResponse', (_, call, args) => {
      if (call.rule?.fail) return false;
      const [, status, headers] = args;
      call.tell('response', { status, headers: pairs(headers) });
      if (isAnswered(call.rule)) args[3] = call.url;
      return undefined;
    });
    listen('__didReceiveIncrementalData', (_, call, [, text]) => {
      if (call.rule?.fail) return false;
      call.isStream = true;
      if (typeof text === 'string') call.tell('body', ofText(text));
      return undefined;
    });
    listen('__didReceiveData', (xhr, call, [, data]) => {
      if (call.rule?.fail) return false;
      if (typeof data === 'string') call.body = xhr._responseType === 'arraybuffer' ? ofBase64(data) : ofText(data);
      return undefined;
    });
    listen('__didCompleteResponse', (xhr, call, args) => {
      forget(xhr, call);
      const fail = call.rule?.fail;
      if (fail) {
        // The mock was answered, for the app it wasn't.
        args[1] = fail;
        args[2] = false;
      }
      const error = args[1];
      if (error) {
        call.tell('error', { error: args[2] ? 'timeout' : String(error) });
        return undefined;
      }
      if (xhr._responseType !== 'blob') {
        call.tell('end', call.isStream ? {} : call.body);
        return undefined;
      }
      const ts = now();
      return () => {
        // Only one that the app hasn't used again for the next call.
        const blob = xhr.readyState === 4 ? quietly(() => xhr.response) : undefined;
        try {
          if (blob) readBlob(blob, (piece) => call.tell('end', { ts, ...piece }));
          else call.tell('end', { ts });
        } catch {
          call.tell('end', { ts });
        }
      };
    });

    wrap(prototype, 'abort', (abort) => function (this: any, ...args: any[]) {
      quietly(() => {
        const call = requests.get(this);
        if (!call) return;
        forget(this, call);
        call.held = undefined;
        cancelled(call);
      });
      return abort.apply(this, args);
    });
  }

  function cancelled(call: Call): void {
    if (call.answeredAt !== undefined) call.tell('end', { cancelled: true });
    else call.tell('error', { error: 'aborted', cancelled: true });
  }

  // -------------------------------------------------------------------------
  // axios: it makes the call a moment later, when the app's lines are gone from the stack
  // -------------------------------------------------------------------------

  /** What the app has asked axios for, and no call was seen of yet. */
  let asked: { path: string; method: string; frames: PhoneFrame[]; until: number }[] = [];
  const pathOf = (url: string) => url.replace(/[?#].*$/, '');

  function watchAxios(axios: any): void {
    const { prototype } = axios.Axios;
    if (typeof prototype.request !== 'function') return;
    wrap(prototype, 'request', (request) => function (this: any, ...args: any[]) {
      quietly(() => {
        const config = typeof args[0] === 'string' ? { ...args[1], url: args[0] } : (args[0] ?? {});
        if (asked.length >= 50) asked.shift();
        asked.push({
          path: pathOf(String(config.url ?? '')).replace(/^\.?\//, ''),
          method: String(config.method ?? 'get').toUpperCase(),
          frames: takeFrames(),
          until: now() + 5000,
        });
      });
      return request.apply(this, args);
    });
  }

  /** Those of the oldest request that this call can be. An interceptor may have changed it, then there are none. */
  function framesOfAxios(method: string, url: string): PhoneFrame[] {
    if (asked.length === 0) return [];
    const at = now();
    asked = asked.filter(({ until }) => until > at);
    const i = asked.findIndex((one) => one.method === method.toUpperCase() && pathOf(url).endsWith(one.path));
    return i < 0 ? [] : asked.splice(i, 1)[0].frames;
  }

  // -------------------------------------------------------------------------
  // expo/fetch, which is the global fetch since SDK 56. It has native code of its own
  // -------------------------------------------------------------------------

  interface Fetch extends Call {
    response?: any;
    /** The app has asked for the body. */
    isRead?: boolean;
    /** The last byte is in. */
    doneAt?: number;
    /** Ends the wait of a rule. */
    stop?: (reason: Error) => void;
  }

  function watchExpoFetch(module: any): void {
    const { NativeRequest: Native, NativeResponse } = module;
    const { prototype: request } = Native;
    const { prototype: response } = NativeResponse;
    const calls = new WeakMap<object, Fetch>();
    /** The response that belongs to a request, and the lines that made it: they are gone by the time it starts. */
    const made = new WeakMap<object, { response: any; frames: PhoneFrame[] }>();

    // A request is made with the response that it is going to fill, and has no way to ask for that later.
    function NativeRequest(answer: any) {
      const one = new Native(answer);
      quietly(() => made.set(one, { response: answer, frames: takeFrames() }));
      return one;
    }
    NativeRequest.prototype = request;
    module.NativeRequest = NativeRequest;
    if (module.NativeRequest !== NativeRequest) return;

    wrap(request, 'start', (start) => function (this: any, ...args: any[]) {
      const [url, init, body] = args;
      const method = init?.method ?? 'GET';
      const { response: answer, frames } = quietly(() => made.get(this)) ?? {};
      const headers = quietly(() => (init?.headers ?? []).map(([name, value]: Header) => [String(name), String(value)])) ?? [];
      const call = quietly(() => newCall(method, String(url), headers, body, frames)) as Fetch | undefined;
      if (!call) return start.apply(this, args);
      quietly(() => {
        calls.set(this, call);
        if (!answer) return;
        calls.set(answer, call);
        // When the last byte is in. The app may ask for the body after that, or never.
        answer.addListener('readyForJSFinalization', () => {
          call.doneAt = now();
          later(() => {
            if (!call.isRead) call.tell('end', { ts: endOf(call) });
          }, 1000);
        });
      });
      call.response = answer;
      const { rule } = call;
      if (!isAnswered(rule)) {
        const started = start.apply(this, args);
        if (!rule?.delayMs) {
          started.then(() => quietly(() => answered(call)), (err: unknown) => failed(call, err));
          return started;
        }
        return slowly(call, started, rule.delayMs).then((value: unknown) => {
          quietly(() => answered(call));
          return value;
        });
      }
      const given = { ...init, method: method === 'HEAD' ? 'HEAD' : 'GET', headers: [] };
      return start.call(this, mockUrl(rule!), given, null).then((value: unknown) => {
        if (rule!.fail) {
          failed(call, rule!.fail);
          throw new Error(rule!.fail);
        }
        quietly(() => {
          if (answer) Object.defineProperty(answer, 'url', { value: String(url), configurable: true });
          answered(call);
        });
        return value;
      }, (err: unknown) => {
        failed(call, err);
        throw err;
      });
    });

    /** What came of `started`, but not before the rule's time is over. */
    function slowly(call: Fetch, started: Promise<unknown>, ms: number): Promise<unknown> {
      return new Promise((resolve, reject) => {
        call.stop = reject;
        later(() => started.then(resolve, (err) => {
          failed(call, err);
          reject(err);
        }), Math.max(0, call.startedAt + ms - now()));
        started.catch(() => {});
      });
    }

    /** A rule may have held back an answer that was complete. */
    const endOf = ({ doneAt = now(), answeredAt = 0 }: Fetch) => Math.max(doneAt, answeredAt);

    function failed(call: Fetch, err: unknown): void {
      call.tell('error', { error: String((err as Error)?.message ?? err) });
    }

    function answered(call: Fetch): void {
      const { response: answer } = call;
      if (!answer) {
        call.tell('end');
        return;
      }
      call.tell('response', { status: answer.status, statusText: answer.statusText, headers: (answer._rawHeaders ?? []).map(([name, value]: Header) => [String(name), String(value)]) });
    }

    /** The app has its body in one piece. */
    const whole = (name: string, piece: (value: any) => Piece) =>
      wrap(response, name, (read) => function (this: any, ...args: any[]) {
        const call = quietly(() => calls.get(this));
        const reading = read.apply(this, args);
        quietly(() => {
          if (!call) return;
          call.isRead = true;
          reading.then((value: any) => quietly(() => call.tell('end', { ts: endOf(call), ...piece(value) })), (err: unknown) => failed(call, err));
        });
        return reading;
      });
    whole('text', ofText);
    whole('arrayBuffer', ofBytes);

    wrap(response, 'startStreaming', (stream) => function (this: any, ...args: any[]) {
      const call = quietly(() => calls.get(this));
      quietly(() => {
        if (!call) return;
        call.isRead = true;
        this.addListener('didReceiveResponseData', (data: Uint8Array) => quietly(() => call.tell('body', ofBytes(data))));
        this.addListener('didComplete', () => call.tell('end'));
        this.addListener('didFailWithError', (err: unknown) => failed(call, err));
      });
      const streaming = stream.apply(this, args);
      quietly(() => {
        // All of it, if it was there already.
        if (call) streaming.then((data: any) => data != null && quietly(() => call.tell('end', { ts: endOf(call), ...ofBytes(data) })), (err: unknown) => failed(call, err));
      });
      return streaming;
    });
    wrap(response, 'cancelStreaming', (cancel) => function (this: any, ...args: any[]) {
      quietly(() => {
        const call = calls.get(this);
        if (call) cancelled(call);
      });
      return cancel.apply(this, args);
    });
    wrap(request, 'cancel', (cancel) => function (this: any, ...args: any[]) {
      quietly(() => {
        const call = calls.get(this);
        if (!call) return;
        cancelled(call);
        call.stop?.(new Error('The operation was aborted.'));
      });
      return cancel.apply(this, args);
    });
  }

  /** Do something with what a module of the bundle exports, once the app has loaded it. In development Metro knows them by name. */
  function whenLoaded(name: RegExp, use: (exports: any) => void): void {
    const modules = globals.__r?.getModules?.();
    const look = (mod: any) => {
      if (!mod || !name.test(mod.verboseName ?? '')) return;
      if (mod.isInitialized) quietly(() => use(mod.publicModule.exports));
      else if (typeof mod.factory === 'function') {
        const { factory } = mod;
        mod.factory = function (this: any, ...args: any[]) {
          const result = factory.apply(this, args);
          quietly(() => use(args[4].exports));
          return result;
        };
      }
    };
    if (typeof modules?.forEach === 'function') modules.forEach(look);
    else for (const id in modules) look(modules[id]);
  }

  if (typeof WebSocket !== 'function' || typeof globals.XMLHttpRequest !== 'function') return;
  connect();
  watchRequests(globals.XMLHttpRequest);
  whenLoaded(/[\\/]axios[\\/](?:index\.js|(?:dist|lib)[\\/].*axios\.c?js)$/, (exports) => watchAxios(exports.Axios ? exports : exports.default));
  whenLoaded(/[\\/]expo[\\/](?:src|build)[\\/]winter[\\/]fetch[\\/]ExpoFetchModule\.[jt]s$/, ({ ExpoFetchModule }) => watchExpoFetch(ExpoFetchModule));
}

try {
  // Metro serves it with development bundles only. This is the second lock on that door.
  if (typeof __DEV__ !== 'undefined' && __DEV__ && !(globalThis as any).__netbridge) {
    Object.defineProperty(globalThis, '__netbridge', { value: true });
    install(__NETBRIDGE__);
  }
} catch {
  /* never break the app */
}
