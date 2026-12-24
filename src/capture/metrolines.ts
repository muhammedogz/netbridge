/**
 * The lines of the app that a call on a phone was made from. The phone knows
 * where in the bundle it was, and Metro has the source map: it is asked the
 * way that React Native itself does for its error screen.
 */
import type * as netType from 'net';
import * as path from 'path';
import type { PhoneFrame } from '../phone';
import type { CodeLine } from '../protocol';
import { HTTP_CLIENT, PACKAGE } from './callsite';
import { cancelLater, later } from './clock';
import { pristineHttpRequest } from './shared';

/** A place in a source file. Undefined for what the bundle has around the modules. */
type Place = CodeLine | undefined;

const MAX_LINES = 5;
/** Metro puts the map together when it is asked for the first time. That takes seconds in a large app. */
const TIMEOUT_MS = 10_000;
const MAX_KNOWN = 20_000;

/** What a call goes through on its way out of React Native: never worth a mention. */
const PLUMBING =
  /[\\/]node_modules[\\/](?:react-native|expo|expo-modules-core|metro-runtime|@expo[\\/]metro-runtime|@react-native[\\/][\w-]+|whatwg-fetch|promise|@babel[\\/]runtime|regenerator-runtime|event-target-shim)[\\/]/;

const IDENTIFIER = /^[\p{ID_Start}$_#][\p{ID_Continue}$]*(?:\.[\p{ID_Start}$_#][\p{ID_Continue}$]*)?$/u;

/** The name of a function, without what Babel adds for an async one. */
function nameOf(given: unknown): string | undefined {
  const name = String(given ?? '').replace(/^\?anon_\d+_/, '');
  // The last are callbacks as Metro calls them, and what Babel makes of a loop.
  return IDENTIFIER.test(name) && !/^(?:anonymous|global)$|\$argument_\d|^_loop\d*$/.test(name) ? name : undefined;
}

/** `load` for `Shop.load` and `_load`. */
const last = (name = '') => name.replace(/^.*\./, '').replace(/^_/, '');

export class MetroLines {
  private readonly known = new Map<string, Place>();
  /** One question at a time: they come in bursts, and Metro has other things to do. */
  private last: Promise<void> = Promise.resolve();

  /**
   * `socket`: the phone's connection to Metro. What that reached, we reach too.
   * `bundle`: the url that the engine has for it, meant for frames without one.
   */
  constructor(
    private readonly socket: netType.Socket,
    private readonly bundle: string
  ) {}

  /** The app's lines among these frames, or else the one of the package that made the call. */
  async of(frames: PhoneFrame[]): Promise<CodeLine[] | undefined> {
    const keys = frames.map(([, line, column, file = this.bundle]) => `${line}:${column}:${file}`);
    const ask = () => {
      const missing = frames.filter((_, i) => !this.known.has(keys[i]));
      return missing.length > 0 ? this.ask(missing) : undefined;
    };
    const asked = this.last.then(ask);
    this.last = asked.catch(() => {});
    await this.last;
    const lines: CodeLine[] = [];
    let guest: CodeLine | undefined;
    /** The async function that Babel's helper runs: next come what it made of that one and the function that calls it. */
    let inHelper: string | undefined;
    frames.forEach(([name], i) => {
      const place = this.known.get(keys[i]);
      if (!place) return;
      if (PLUMBING.test(place.file)) {
        if (/asyncToGenerator\.js$/.test(place.file)) inHelper = lines[lines.length - 1]?.name;
        return;
      }
      const line = { ...place, name: nameOf(name) ?? place.name };
      if (inHelper && last(line.name) === last(inHelper)) return;
      inHelper = undefined;
      if (PACKAGE.test(place.file)) {
        if (!HTTP_CLIENT.test(place.file)) guest ??= line;
        return;
      }
      const same = lines.find((one) => one.file === line.file && one.line === line.line);
      if (same) same.name ??= line.name;
      else if (lines.length < MAX_LINES) lines.push(line);
    });
    return lines.length > 0 ? lines : guest && [guest];
  }

  private async ask(frames: PhoneFrame[]): Promise<void> {
    if (this.known.size > MAX_KNOWN) this.known.clear();
    const stack = frames.map(([methodName, lineNumber, column, file = this.bundle]) => ({
      methodName,
      lineNumber,
      // The engine counts them from one, Metro from zero.
      column: column - 1,
      file,
    }));
    const answer = JSON.parse(await this.post(JSON.stringify({ stack }))) as { stack?: { file?: unknown; lineNumber?: unknown; methodName?: unknown }[] };
    frames.forEach(([, line, column, file = this.bundle], i) => {
      const { file: source, lineNumber, methodName } = answer.stack?.[i] ?? {};
      const isFound = typeof source === 'string' && path.isAbsolute(source) && Number.isInteger(lineNumber);
      this.known.set(`${line}:${column}:${file}`, isFound ? { file: source, line: lineNumber as number, name: nameOf(methodName) } : undefined);
    });
  }

  private post(body: string): Promise<string> {
    const { localAddress: host, localPort: port, encrypted } = this.socket as netType.Socket & { encrypted?: boolean };
    return new Promise((resolve, reject) => {
      if (encrypted || !port) {
        reject(new Error('not reachable'));
        return;
      }
      const headers = { host: `localhost:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
      const req = pristineHttpRequest({ host, port, method: 'POST', path: '/symbolicate', headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      const timer = later(() => req.destroy(new Error('no answer')), TIMEOUT_MS);
      timer.unref();
      req.on('close', () => cancelLater(timer));
      req.on('error', reject).end(body);
    });
  }
}
