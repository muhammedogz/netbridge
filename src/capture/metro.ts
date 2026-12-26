/**
 * Metro, the dev server of React Native and Expo. A phone gets its JavaScript
 * from here, so this puts a script (see phone.ts) into the development bundles
 * on their way out. It tells of the app's calls over a WebSocket on Metro's
 * own port, since the phone can reach that one, and the collector it can't.
 *
 * - Only the answer to a phone is changed. Metro and its cache never see the
 *   script, and neither does `expo export`, `react-native bundle` or a release
 *   build: those write files, and ask no server for them.
 * - Everyone in the same network can reach Metro, load the bundle, and find the
 *   token in there. With it one can tell of calls that nobody made and see the
 *   mock rules. Nothing that was captured can be read this way. Web pages are
 *   kept out by the names of the hosts.
 */
import * as fs from 'fs';
import type * as httpType from 'http';
import { isIP } from 'net';
import type * as netType from 'net';
import * as path from 'path';
import { parseAllowedHosts } from '../collector/guard';
import { mockAction } from '../matching';
import type { PhoneFrame, PhoneMessage } from '../phone';
import type { CodeLine, MockRule } from '../protocol';
import { setting } from '../settings';
import { cancelLater, later, now } from './clock';
import { knownRules } from './mocks';
import { MetroLines } from './metrolines';
import { config, nextId, uncapturedRequest } from './shared';

const PREFIX = '/__netbridge/';
/** Loaded for a phone: most processes of an app never see one. */
const crypto = () => require('crypto') as typeof import('crypto');
/** In the path of all that the script asks for. Made with the first script. */
let token = '';
/** Whether a phone was given the script. Until then there is nothing at that path. */
let isUsed = false;

const MAX_PHONES = 32;
/** A message has one body, and base64 or JSON makes that longer. */
const MAX_MESSAGE = 4 * config.bodyLimit + 1024 * 1024;
/** Bytes that may wait for a slow collector. */
const MAX_UNSENT = 32 * 1024 * 1024;

let hasMetro = false;

/** Whether Metro runs in this process. Asked only when someone wants a bundle. */
function runsMetro(): boolean {
  hasMetro ||= Object.keys(require.cache ?? {}).some((file) => /[\\/]metro[\\/]src[\\/]Server\.js$/.test(file));
  return hasMetro;
}

const allowed = parseAllowedHosts(setting('NETBRIDGE_ALLOWED_HOSTS'));

/**
 * Whether a phone would call this machine that. With a name of its own a web
 * page could have the browser take it for Metro's (DNS rebinding).
 */
function isHost(host: string | undefined): host is string {
  if (!host?.match(/^[\w.:[\]-]+$/)) return false;
  const name = host.replace(/:\d+$/, '').toLowerCase();
  // The last are those of `expo start --tunnel`.
  return isIP(name.replace(/^\[|\]$/g, '')) > 0 || !name.includes('.') || /\.(?:local|exp\.direct)$/.test(name) || allowed.has(name);
}

/** The scheme that the phone used: a tunnel takes https and passes on http. */
function schemeOf({ headers, socket }: httpType.IncomingMessage): string {
  const isSecure = (socket as { encrypted?: boolean }).encrypted || String(headers['x-forwarded-proto']).startsWith('https');
  return isSecure ? 'https' : 'http';
}

// ---------------------------------------------------------------------------
// The script, on its way to the phone
// ---------------------------------------------------------------------------

let script: string | undefined;

/** The script, with what it has to know. Empty when it can't be read: then the bundle stays as it is. */
function scriptFor(req: httpType.IncomingMessage): string {
  if (script === undefined) {
    try {
      script = fs.readFileSync(path.join(__dirname, 'phone.js'), 'utf8').trim();
    } catch {
      script = '';
    }
    // A second line would move all lines after it away from where the source map has them.
    if (/[\r\n]/.test(script)) script = '';
  }
  token ||= crypto().randomBytes(24).toString('hex');
  const url = `${schemeOf(req)}://${req.headers.host}${PREFIX}${token}/`;
  const settings = JSON.stringify({ url, rules: forPhone(knownRules()), port: config.port, bodyLimit: Math.min(config.bodyLimit, 1024 * 1024) });
  // Two characters that end a line in older engines.
  const safe = settings.replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
  return script.replace('__NETBRIDGE__', () => safe);
}

/** What a phone needs of the rules: Metro asks the collector for the rest. */
function forPhone(rules: MockRule[]): object[] {
  return rules.map(({ response, ...rule }) => (response ? { ...rule, response: { status: response.status } } : rule));
}

/** The last line that runs a module, and the comments after it. */
const LAST_RUN = /^\n__r\([^()\n]*\);?(?:\n\/\/[^\n]*)*\s*$/;

/**
 * The bundle with the script in it. The last thing a bundle does is to run
 * the app, after React Native has set up its globals, so it goes in front of
 * that, on the same line. A part of a bundle that is loaded later runs nothing.
 */
function withScript(bundle: string, req: httpType.IncomingMessage): string {
  const at = bundle.lastIndexOf('\n__r(');
  // Before the globals are there, there is nothing to watch.
  if (at < 0 || bundle.lastIndexOf('\n__r(', at - 1) < 0 || !LAST_RUN.test(bundle.slice(at))) return bundle;
  const added = scriptFor(req);
  if (!added) return bundle;
  isUsed = true;
  return `${bundle.slice(0, at + 1)}${added};${bundle.slice(at + 1)}`;
}

/** Whether a phone asks for the app with this. In a browser there is a network tab already. */
function isAppBundle({ url = '', method, headers }: httpType.IncomingMessage): boolean {
  if (method !== 'GET' || !/^[^?]*\.bundle(?:\?|\/\/&)/.test(url)) return false;
  const query = new URLSearchParams(url.replace(/^[^?]*?(?:\?|\/\/&)/, ''));
  const platform = query.get('platform');
  return Boolean(platform) && platform !== 'web' && query.get('dev') !== 'false' && query.get('modulesOnly') !== 'true' && query.get('runModule') !== 'false' && isHost(headers.host);
}

function changeBundle(req: httpType.IncomingMessage, res: httpType.ServerResponse): void {
  // What the phone has from before may name other rules, and a token that is no more.
  delete req.headers['if-modified-since'];
  // Or it comes compressed. No loss: React Native asks for a multipart answer, and that never is.
  delete req.headers['accept-encoding'];
  const { write, end, writeHead } = res;
  /** The headers of the bundle, which name its length. They wait for it: a middleware that could compress it asks for them first. */
  let head: any[] | undefined;
  const sendHead = () => {
    const args = head;
    head = undefined;
    if (args) (writeHead as any).apply(res, args);
  };
  /** Of the part that has the bundle, which is told with its length. */
  let partHead: string | undefined;

  res.writeHead = function (this: typeof res, ...args: any[]) {
    if (args[0] !== 200 || args.length > 1 || this.headersSent || !this.getHeader('x-metro-delta-id')) return (writeHead as any).apply(this, args);
    head = args;
    return this;
  } as typeof res.writeHead;

  res.write = function (this: typeof res, ...args: any[]) {
    sendHead();
    const [text] = args;
    if (typeof text === 'string') {
      if (partHead !== undefined) {
        const own = partHead;
        partHead = undefined;
        const changed = quietly(() => withScript(text, req)) ?? text;
        write.call(this, own.replace(/^(content-length: )\d+/im, `$1${Buffer.byteLength(changed)}`), 'utf8');
        args[0] = changed;
      } else if (/^x-metro-delta-id: /im.test(text.slice(0, 4096)) && text.endsWith('\r\n\r\n')) {
        partHead = text;
        return true;
      }
    }
    return (write as any).apply(this, args);
  } as typeof res.write;

  res.end = function (this: typeof res, ...args: any[]) {
    if (partHead !== undefined) {
      write.call(this, partHead, 'utf8');
      partHead = undefined;
    }
    const [text] = args;
    if (typeof text === 'string' && !this.headersSent && this.statusCode === 200 && this.getHeader('x-metro-delta-id') && !this.getHeader('content-encoding')) {
      const changed = quietly(() => withScript(text, req)) ?? text;
      if (this.getHeader('content-length')) this.setHeader('content-length', Buffer.byteLength(changed));
      args[0] = changed;
    }
    sendHead();
    return (end as any).apply(this, args);
  } as typeof res.end;
}

function quietly<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// What the script asks for
// ---------------------------------------------------------------------------

/** The rest of the path for one who knows the token, and is no web page. */
function askedFor({ url = '', headers }: httpType.IncomingMessage): string | undefined {
  if (!isUsed || !url.startsWith(PREFIX)) return undefined;
  const given = Buffer.from(url.slice(PREFIX.length, PREFIX.length + token.length));
  if (given.length !== token.length || !crypto().timingSafeEqual(given, Buffer.from(token))) return undefined;
  if (!isHost(headers.host)) return undefined;
  // React Native sends one with a WebSocket, made of the url that it is for. A page has its own.
  const { origin } = headers;
  if (origin && origin.replace(/^\w+:\/\//, '') !== headers.host) return undefined;
  return url.slice(PREFIX.length + token.length + 1);
}

/** Answer a call that a rule mocks. */
function mock(id: string, res: httpType.ServerResponse): void {
  const gone = () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  };
  const rule = knownRules().find((one) => one.id === id);
  if (rule && mockAction(rule) === 'fail') {
    // The script makes a failure of it.
    const timer = later(() => res.writeHead(204).end(), rule.delayMs ?? 0);
    res.on('close', () => cancelLater(timer));
    return;
  }
  const headers = { host: `127.0.0.1:${config.port}`, 'x-netbridge-token': config.token };
  const ask = uncapturedRequest({ host: '127.0.0.1', port: config.port, path: `/__mock/${encodeURIComponent(id)}`, headers, agent: false }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.on('error', gone).pipe(res);
  });
  ask.on('error', gone).end();
  res.on('close', () => ask.destroy());
}

/** Look at a request before the app's server gets it. True for one that was meant for netbridge. */
export function takeRequest(req: httpType.IncomingMessage, res: httpType.ServerResponse): boolean {
  const { url } = req;
  if (!url || (!url.includes('.bundle') && !url.startsWith(PREFIX))) return false;
  if (isAppBundle(req) && runsMetro()) changeBundle(req, res);
  const id = /^mock\/([^/?]+)$/.exec(askedFor(req) ?? '')?.[1];
  if (!id || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  mock(quietly(() => decodeURIComponent(id)) ?? id, res);
  return true;
}

/** The same for one that wants to become a WebSocket. */
export function takeUpgrade(req: httpType.IncomingMessage, socket: netType.Socket): boolean {
  const [, time, bundle] = /^calls\?now=(\d+)&bundle=([^&]*)$/.exec(askedFor(req) ?? '') ?? [];
  const key = req.headers['sec-websocket-key'];
  if (!time || !key || phones.size >= MAX_PHONES) return false;
  phones.add(new Phone(socket, key, Number(time), quietly(() => decodeURIComponent(bundle)) ?? ''));
  return true;
}

// ---------------------------------------------------------------------------
// The connection of a phone
// ---------------------------------------------------------------------------

const phones = new Set<Phone>();

const isText = (value: unknown, max = 64 * 1024): value is string => typeof value === 'string' && value.length <= max;
const isPair = (value: unknown): value is [string, string] => Array.isArray(value) && value.length === 2 && value.every((part) => isText(part));
const isFrame = (value: any): value is PhoneFrame =>
  Array.isArray(value) && isText(value[0], 1000) && Number.isInteger(value[1]) && Number.isInteger(value[2]) && (value[3] == null || isText(value[3], 4096));
const PHASES = new Set(['start', 'request', 'response', 'body', 'end', 'error']);

const OPCODE = { rest: 0, text: 1, close: 8, ping: 9, pong: 10 };

/** One app on one phone, from its start to a reload. To the collector it is a process. */
class Phone {
  private readonly id = nextId();
  /** What to add to the time of the phone to have ours. */
  private readonly ahead: number;
  private readonly lines: MetroLines;
  private readonly link: httpType.ClientRequest;
  private unread: Buffer = Buffer.alloc(0);
  /** The start of a message that comes in parts. */
  private parts: Buffer[] = [];
  /** Messages go on in the order they came, each once the lines of its call are known. */
  private last: Promise<void> = Promise.resolve();
  private isClosed = false;

  constructor(
    private readonly socket: netType.Socket,
    key: string,
    phoneTime: number,
    bundle: string
  ) {
    this.ahead = now() - phoneTime;
    this.lines = new MetroLines(socket, bundle);
    this.link = this.connect();
    const accept = crypto().createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (chunk: Buffer) => {
      try {
        this.read(chunk);
      } catch {
        this.close();
      }
    });
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
    socket.on('end', () => this.close());
  }

  /** The connection to the collector. Its answer is the list of rules, and again whenever they change. */
  private connect(): httpType.ClientRequest {
    const headers = {
      host: `127.0.0.1:${config.port}`,
      'content-type': 'application/x-ndjson',
      'x-netbridge-token': config.token,
      'x-netbridge-live': '1',
      'x-netbridge-agent': 'react-native',
    };
    const link = uncapturedRequest({ host: '127.0.0.1', port: config.port, method: 'POST', path: '/ingest', headers, agent: false });
    link.on('socket', (socket) => socket.unref());
    link.on('error', () => this.close());
    link.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('error', () => {});
      res.on('close', () => this.close());
      res.on('data', (chunk: string) => {
        const lines = (text + chunk).split('\n');
        text = lines.pop()!;
        for (const line of lines) {
          const rules = line.startsWith('[') ? quietly(() => JSON.parse(line) as MockRule[]) : undefined;
          if (rules) this.say({ rules });
        }
      });
    });
    link.flushHeaders();
    return link;
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    phones.delete(this);
    this.socket.destroy();
    // The collector ends the calls that are still open.
    void this.last.then(() => this.link.end());
  }

  private say(message: object): void {
    if (this.isClosed) return;
    this.write(OPCODE.text, Buffer.from(JSON.stringify(message)));
  }

  private write(opcode: number, data: Buffer): void {
    const { length } = data;
    const head = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
    head[0] = 0x80 | opcode;
    head[1] = length < 126 ? length : length < 65536 ? 126 : 127;
    if (length >= 65536) head.writeBigUInt64BE(BigInt(length), 2);
    else if (length >= 126) head.writeUInt16BE(length, 2);
    this.socket.write(Buffer.concat([head, data]));
  }

  /** Take the frames of a WebSocket out of what came in. A throw ends the connection. */
  private read(chunk: Buffer): void {
    let data = this.unread.length ? Buffer.concat([this.unread, chunk]) : chunk;
    for (;;) {
      let at = 2;
      if (data.length < at) break;
      let length = data[1] & 0x7f;
      // A client masks all that it sends.
      if (!(data[1] & 0x80) || data[0] & 0x70) throw new Error('not a frame');
      if (length === 126) {
        if (data.length < 4) break;
        length = data.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (data.length < 10) break;
        length = Number(data.readBigUInt64BE(2));
        at = 10;
      }
      if (length > MAX_MESSAGE) throw new Error('too long');
      if (data.length < at + 4 + length) break;
      const mask = data.subarray(at, at + 4);
      const payload = Buffer.from(data.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < length; i++) payload[i] ^= mask[i & 3];
      this.frame(data[0] & 0x0f, Boolean(data[0] & 0x80), payload);
      data = data.subarray(at + 4 + length);
    }
    this.unread = data;
  }

  private frame(opcode: number, isLast: boolean, payload: Buffer): void {
    if (opcode === OPCODE.close) this.close();
    if (opcode === OPCODE.ping) this.write(OPCODE.pong, payload);
    if (opcode !== OPCODE.text && opcode !== OPCODE.rest) return;
    this.parts.push(payload);
    if (this.parts.reduce((size, part) => size + part.length, 0) > MAX_MESSAGE) throw new Error('too long');
    if (!isLast) return;
    const text = Buffer.concat(this.parts.splice(0)).toString('utf8');
    const message = quietly(() => JSON.parse(text) as PhoneMessage);
    const pass = () => {
      // Now it may send more.
      this.say({ took: text.length });
    };
    if (!message || !Number.isInteger(message.n) || !PHASES.has(message.phase) || !Number.isFinite(message.ts)) {
      pass();
      return;
    }
    // Asked for right away, and waited for in line.
    const lines = message.phase === 'start' && Array.isArray(message.frames) ? this.lines.of(message.frames.filter(isFrame).slice(0, 40)) : undefined;
    this.last = this.last.then(async () => {
      this.tell(message, await lines);
      pass();
    }).catch(() => {});
  }

  /** Pass on a message as one of an agent. Only what is known to be right: anyone in the network may have sent it. */
  private tell(message: PhoneMessage, stack: CodeLine[] | undefined): void {
    const { n, phase, ts, method, url, headers, mocked, mockAction: action, text, body, size, status, statusText, cancelled, error } = message;
    const { link } = this;
    if (link.destroyed || link.writableLength > 2 * MAX_UNSENT) return;
    let piece = isText(text, MAX_MESSAGE) ? Buffer.from(text) : isText(body, MAX_MESSAGE) ? Buffer.from(body, 'base64') : undefined;
    // What a text has in characters says little of the bytes that it has.
    let whole = Number.isSafeInteger(size) && size! > 0 ? size : undefined;
    if (piece && piece.length > config.bodyLimit) {
      whole = Math.max(whole ?? 0, piece.length);
      piece = piece.subarray(0, config.bodyLimit);
    }
    if (piece && link.writableLength > MAX_UNSENT) {
      whole = Math.max(whole ?? 0, piece.length);
      piece = Buffer.alloc(0);
    }
    const isStart = phase === 'start';
    if (isStart && (!isText(url) || !isText(method, 100))) return;
    link.write(
      `${JSON.stringify({
        id: `${this.id}-${n}`,
        phase,
        ts: ts + this.ahead,
        headers: Array.isArray(headers) ? headers.filter(isPair).slice(0, 500) : undefined,
        body: piece?.toString('base64'),
        size: whole,
        ...(isStart && {
          pid: process.pid,
          method,
          url,
          stack,
          mocked: isText(mocked, 1000) ? mocked : undefined,
          mockAction: action === 'fail' || action === 'delay' || action === 'response' ? action : undefined,
        }),
        // The phone decompresses before anyone gets to see it.
        ...(phase === 'response' && { status: Number.isInteger(status) ? status : 0, statusText: isText(statusText, 1000) ? statusText : undefined, decoded: true }),
        ...((phase === 'end' || phase === 'error') && { cancelled: cancelled === true || undefined }),
        ...(phase === 'error' && { error: isText(error) ? error : 'failed' }),
      })}\n`
    );
  }
}
