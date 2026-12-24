/**
 * How Dart is made to load our agent. No variable does that, so options of
 * netbridge's own are put into the command: Dart opens its VM service, by which
 * its debugger works, writes down where that is, and waits before main(). Then
 * netbridge loads the agent through the service and has the app go on. The agent
 * writes what it sees to files in a folder, which are read here.
 *
 * Flutter does without the wait, see flutter.ts.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { mockedBody } from './charset';
import { DartStack } from './dartstack';
import { flutterCommand } from './flutter';
import type { MockRule } from './protocol';
import { VmService } from './vmservice';
import type { Answer } from './vmservice';

export const dartAgent = (dist: string): string => path.join(dist, 'agents', 'dart');

/** How long an app may be held back before main(), at most. */
const LOAD_MS = 5000;
/** How often the files are looked at. The system tells of changes too, but not on every kind of drive. */
const POLL_MS = 200;
/** How often a phone is asked for news that it didn't tell of. The agent takes longer than that for a sign that netbridge is gone. */
const PULL_MS = 2000;
/** How often the service of an app is tried that doesn't let us in, and the time between. */
const TRIES = 20;
const RETRY_MS = 500;

/** A file that tells where a service is. One with `keep` in its name has a debugger that lets the app go on. */
const INFO = /^vm-.*\.(?:json|txt)$/;
const KEEPS = /-keep\./;
/** What the agent of one isolate has written: the process, the isolate and the number of the file. */
const MESSAGES = /^((\d+)-.*)-(\d+)\.ndjson$/;

const ofDart = /^dart(?:\.exe|\.bat)?$/i;
const isOption = (word: string) => word.startsWith('-');

/**
 * The options of ours for `dart <words>`, and nothing for one that runs no app:
 * `dart pub get`, `dart compile`. front-dart.sh does the same.
 */
export function dartOptions(words: string[], folder: string, name: string): string[] {
  let at = words.findIndex((word) => !isOption(word));
  if (at < 0) return [];
  if (words[at] === 'run') {
    const target = words.findIndex((word, i) => i > at && !isOption(word));
    at = target < 0 ? words.length : target;
  } else if (!words[at].endsWith('.dart')) return [];
  const given = words.slice(0, at);
  const has = (option: RegExp) => given.some((word) => option.test(word));
  // It can only write to one file.
  if (has(/^--write-service-info/)) return [];
  const keeps = has(/^--pause-isolates-on-start$/);
  const own = has(/^--(?:enable-vm-service|observe)\b/)
    ? []
    : // It would print where it is. And without the tools for debugging it starts faster.
      ['-DSILENT_VM_SERVICE=true', '--enable-vm-service=0', '--no-dds'];
  return [...own, ...(keeps ? [] : ['--pause-isolates-on-start']), `--write-service-info=${path.join(folder, `vm-${name}${keeps ? '-keep' : ''}.json`)}`];
}

/** The rules with their answers, for an app that can't reach the collector. */
function forPhone(rules: MockRule[]): unknown[] {
  return rules.map((rule) => {
    if (!rule.response) return rule;
    const { bytes, headers } = mockedBody(rule.response);
    const pairs = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((one) => [name, String(one)]));
    return { ...rule, response: { status: rule.response.status, headers: pairs, body: Buffer.from(bytes ?? '').toString('base64') } };
  });
}

interface Options {
  /** What the agent finds in NETBRIDGE_DART. */
  folder: string;
  agent: string;
  port: number;
  token: string;
  mocks: { list(): MockRule[]; onChange(listener: (rules: MockRule[]) => void): void };
  onApp?: (pid: number) => void;
}

/** The connection to the collector that an app would have if it had one. */
class Report {
  private readonly req: http.ClientRequest;
  readonly done: Promise<void>;

  constructor(
    { port, token }: Options,
    private readonly stack: DartStack
  ) {
    const headers = { 'content-type': 'application/x-ndjson', 'x-netbridge-token': token, 'x-netbridge-live': '1', 'x-netbridge-agent': 'dart' };
    this.req = http.request({ host: '127.0.0.1', port, path: '/ingest', method: 'POST', headers, agent: false });
    this.done = new Promise((resolve) => this.req.on('close', resolve));
    this.req.on('response', (res) => res.resume());
    this.req.on('error', () => {});
    this.req.flushHeaders();
  }

  line(text: string): void {
    let message: Answer;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message.trace === 'string') {
      message.stack = this.stack.lines(message.trace, message.origin);
      delete message.trace;
      delete message.origin;
    }
    this.req.write(`${JSON.stringify(message)}\n`);
  }

  end(): void {
    this.req.end();
  }
}

/** The files of one isolate. */
class Tail {
  private number = 0;
  private offset = 0;
  private rest = Buffer.alloc(0);

  constructor(
    private readonly base: string,
    readonly pid: number,
    readonly report: Report
  ) {}

  /** Read what is new. A file that has a successor is over, and gets deleted. */
  read(): void {
    for (;;) {
      const file = `${this.base}-${this.number}.ndjson`;
      const isOver = fs.existsSync(`${this.base}-${this.number + 1}.ndjson`);
      let data: Buffer;
      try {
        data = this.readFrom(file);
      } catch {
        return;
      }
      this.take(data);
      if (!isOver) return;
      fs.rmSync(file, { force: true });
      this.number += 1;
      this.offset = 0;
    }
  }

  private readFrom(file: string): Buffer {
    const { size } = fs.statSync(file);
    if (size <= this.offset) return Buffer.alloc(0);
    const data = Buffer.alloc(size - this.offset);
    const fd = fs.openSync(file, 'r');
    try {
      const length = fs.readSync(fd, data, 0, data.length, this.offset);
      this.offset += length;
      return data.subarray(0, length);
    } finally {
      fs.closeSync(fd);
    }
  }

  private take(data: Buffer): void {
    let rest = Buffer.concat([this.rest, data]);
    for (let to = rest.indexOf(10); to >= 0; to = rest.indexOf(10)) {
      this.report.line(rest.toString('utf8', 0, to));
      rest = rest.subarray(to + 1);
    }
    this.rest = rest;
  }
}

/** What there is to know of a process. */
interface App {
  pid: number;
  stack: DartStack;
  isOver: boolean;
}

export class DartApps {
  private readonly infos = new Map<string, string>();
  private readonly apps = new Map<number, App>();
  private readonly tails = new Map<string, Tail>();
  private readonly services = new Set<VmService>();
  private readonly reports = new Set<Report>();
  private readonly phones = new Set<(rules: MockRule[]) => void>();
  private readonly timer: NodeJS.Timeout;
  private watcher: fs.FSWatcher | undefined;

  constructor(private readonly options: Options) {
    const { folder, mocks } = options;
    this.writeRules(mocks.list());
    mocks.onChange((rules) => {
      this.writeRules(rules);
      for (const tell of this.phones) tell(rules);
    });
    try {
      this.watcher = fs.watch(folder, () => this.look());
      this.watcher.on('error', () => {});
      this.watcher.unref();
    } catch {
      // The timer does it.
    }
    this.timer = setInterval(() => this.look(), POLL_MS);
    this.timer.unref();
  }

  /** `command` with what makes Dart and Flutter tell of their calls. */
  command(command: string[]): string[] {
    try {
      const [program, ...words] = command;
      const { folder, agent } = this.options;
      if (ofDart.test(path.basename(program))) return [program, ...dartOptions(words, folder, 'main'), ...words];
      return flutterCommand(command, folder, agent);
    } catch {
      return command;
    }
  }

  /** The command is over. Read what is left, and clean up. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    this.watcher?.close();
    this.look();
    for (const service of [...this.services]) service.close();
    for (const report of this.reports) report.end();
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise((resolve) => (timer = setTimeout(resolve, 1000)));
    await Promise.race([Promise.all([...this.reports].map((report) => report.done)), patience]);
    clearTimeout(timer);
    this.remove();
  }

  /** The folder has what was in the calls. */
  remove(): void {
    fs.rmSync(this.options.folder, { recursive: true, force: true, maxRetries: 3 });
  }

  /** In one step, as an app can read it at any time. */
  private writeRules(rules: MockRule[]): void {
    const file = path.join(this.options.folder, 'rules.json');
    try {
      const short = rules.map((rule) => (rule.response ? { ...rule, response: { status: rule.response.status } } : rule));
      fs.writeFileSync(`${file}.new`, JSON.stringify(short));
      fs.renameSync(`${file}.new`, file);
    } catch {
      // The folder is gone, or Windows has an app read the file right now.
      setTimeout(() => fs.existsSync(this.options.folder) && this.writeRules(this.options.mocks.list()), 100).unref();
    }
  }

  private look(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.folder);
    } catch {
      return;
    }
    for (const name of names) {
      if (INFO.test(name)) this.readInfo(name);
      const [, base, pid] = MESSAGES.exec(name) ?? [];
      if (!base || this.tails.has(base)) continue;
      const app = this.apps.get(Number(pid));
      this.tails.set(base, new Tail(path.join(this.options.folder, base), Number(pid), this.report(app?.stack ?? new DartStack())));
    }
    for (const [base, tail] of this.tails) {
      const isOver = this.apps.get(tail.pid)?.isOver;
      tail.read();
      if (!isOver) continue;
      tail.report.end();
      this.tails.delete(base);
      for (const name of names) if (name.startsWith(`${base}-`)) fs.rmSync(path.join(this.options.folder, name), { force: true });
    }
  }

  private report(stack: DartStack): Report {
    const report = new Report(this.options, stack);
    this.reports.add(report);
    report.done.then(() => this.reports.delete(report));
    return report;
  }

  private readInfo(name: string): void {
    let text: string;
    try {
      text = fs.readFileSync(path.join(this.options.folder, name), 'utf8').trim();
    } catch {
      return;
    }
    if (this.infos.get(name) === text) return;
    // Dart writes JSON, and Flutter only the address.
    const uri = /(?:http|ws)s?:\/\/[^"\s]+/.exec(text)?.[0];
    if (!uri || (text.startsWith('{') && !text.endsWith('}'))) return;
    this.infos.set(name, text);
    const session = name.endsWith('.txt') ? new Phone(this.options, () => this.report(new DartStack(process.cwd())), this.phones) : new Paused(this.options, !KEEPS.test(name), this.apps);
    this.keepTrying(uri, session);
  }

  /** An app that waits would do so forever if nobody came. It is gone once nothing takes the connection. */
  private async keepTrying(uri: string, session: Paused | Phone): Promise<void> {
    for (let i = 0; i < TRIES; i++) {
      try {
        await this.connect(uri, session);
        return;
      } catch (err) {
        if (process.env.NETBRIDGE_DEBUG) console.error(`[netbridge] ${(err as Error).message}`);
        if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED') return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS).unref());
    }
  }

  private async connect(uri: string, session: Paused | Phone): Promise<void> {
    let service: VmService | undefined;
    // Events come in while the first calls are still being made.
    const early: Answer[] = [];
    service = await VmService.connect(
      uri,
      (event) => (service ? session.onEvent(event) : early.push(event)),
      () => {
        if (service) this.services.delete(service);
        session.onClose();
      }
    );
    this.services.add(service);
    for (const event of early) session.onEvent(event);
    try {
      await session.start(service);
    } catch (err) {
      service.close();
      throw err;
    }
  }
}

/** An app that waits before main(). Whatever goes wrong in here, it has to go on. */
class Paused {
  private service!: VmService;
  private readonly seen = new Set<string>();
  private app: App | undefined;
  private isOver = false;
  /** What came before `app` was known. */
  private early: Answer[] = [];

  constructor(
    private readonly options: Options,
    private readonly mayResume: boolean,
    private readonly apps: Map<number, App>
  ) {}

  async start(service: VmService): Promise<void> {
    this.service = service;
    this.isOver = false;
    // In this order: an isolate that starts meanwhile is told of, or in the list, or both.
    await Promise.all([service.call('streamListen', { streamId: 'Debug' }), service.call('streamListen', { streamId: 'Isolate' })]);
    const vm = await service.call('getVM');
    const pid = Number(vm.pid);
    this.app = { pid, stack: new DartStack(), isOver: this.isOver };
    this.apps.set(pid, this.app);
    for (const event of this.early.splice(0)) this.onEvent(event);
    // One that started before is in the list, and may be told of as well.
    for (const { id } of vm.isolates ?? []) this.look(id);
  }

  onEvent(event: Answer): void {
    const { kind, isolate } = event;
    if (!this.app) this.early.push(event);
    if (!isolate || !this.app) return;
    if (kind === 'PauseStart') this.load(isolate.id);
    if (kind === 'IsolateRunnable') this.look(isolate.id);
  }

  onClose(): void {
    this.isOver = true;
    if (this.app) this.app.isOver = true;
  }

  private look(isolateId: string): void {
    this.service.call('getIsolate', { isolateId }).then(
      (isolate) => {
        if (isolate.pauseEvent?.kind === 'PauseStart') this.load(isolateId);
        // It runs, so this comes too late for its first calls, and for the zone.
        else if (isolate.runnable) this.startIn(isolateId).catch(() => {});
      },
      () => {}
    );
  }

  /** Load the agent into the isolate that waits, and have it go on. */
  private async load(isolateId: string): Promise<void> {
    if (this.seen.has(isolateId)) return;
    this.seen.add(isolateId);
    let isLate = false;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, LOAD_MS))).then(() => (isLate = true));
    // Only the first one has to wait. No other is to get stuck if netbridge is killed.
    if (this.mayResume) this.service.call('setFlag', { name: 'pause_isolates_on_start', value: 'false' }).catch(() => {});
    try {
      await Promise.race([this.install(isolateId, () => isLate), late]);
    } catch (err) {
      if (process.env.NETBRIDGE_DEBUG) console.error(`[netbridge] ${(err as Error).message}`);
    }
    clearTimeout(timer);
    if (this.mayResume) await this.service.call('resume', { isolateId }).catch(() => {});
  }

  private async libraries(isolateId: string): Promise<(name: string) => string> {
    const { libraries = [], rootLib } = await this.service.call('getIsolate', { isolateId });
    if (this.app && rootLib?.uri) this.app.stack.root = rootLib.uri;
    return (name) => {
      const library = libraries.find(({ uri }: Answer) => uri === name);
      if (!library) throw new Error(`there is no ${name}`);
      return library.id;
    };
  }

  private get main(): string {
    return pathToFileURL(path.join(this.options.agent, 'main.dart')).href;
  }

  private async install(isolateId: string, isLate: () => boolean): Promise<void> {
    let libraryOf = await this.libraries(isolateId);
    // An isolate that shares its code with one from before has it already.
    if (!this.seen.has(this.main)) {
      const loaded = await this.evaluate(isolateId, libraryOf('dart:mirrors'), `(() { _IsolateMirror._loadUri(${JSON.stringify(this.main).replaceAll('$', '\\$')}); return true; })()`);
      if (loaded.valueAsString !== 'true') throw new Error(`could not load the agent: ${loaded.message}`);
      this.seen.add(this.main);
      libraryOf = await this.libraries(isolateId);
    }
    if (isLate()) return;
    const zone = await this.service.call('invoke', { isolateId, targetId: libraryOf(this.main), selector: 'start', argumentIds: [] });
    if (zone.kind === 'Null' || !zone.id) return;
    // What main() starts in, and with it all that the app does.
    if (isLate()) return;
    await this.evaluate(isolateId, libraryOf('dart:async'), 'Zone._current = netbridge as dynamic', { netbridge: zone.id });
    this.options.onApp?.(this.app?.pid ?? 0);
  }

  private async startIn(isolateId: string): Promise<void> {
    if (this.seen.has(isolateId) || !this.seen.has(this.main)) return;
    this.seen.add(isolateId);
    const libraryOf = await this.libraries(isolateId);
    await this.service.call('invoke', { isolateId, targetId: libraryOf(this.main), selector: 'start', argumentIds: [] });
  }

  private evaluate(isolateId: string, targetId: string, expression: string, scope?: Answer): Promise<Answer> {
    return this.service.call('evaluate', { isolateId, targetId, expression, ...(scope && { scope }) });
  }
}

/** An app on Flutter, with the agent in it from the start. What that has to tell is fetched. */
class Phone {
  private service!: VmService;
  /** What wakes up the one that fetches, for each isolate. */
  private readonly wake = new Map<string, () => void>();
  private tell = (_: MockRule[]) => {};

  constructor(
    private readonly options: Options,
    private readonly report: () => Report,
    private readonly phones: Set<(rules: MockRule[]) => void>
  ) {}

  async start(service: VmService): Promise<void> {
    this.service = service;
    this.tell = (rules) => {
      for (const id of this.wake.keys()) this.sendRules(id, rules).catch(() => {});
    };
    this.phones.add(this.tell);
    const [vm] = await Promise.all([
      service.call('getVM'),
      service.call('streamListen', { streamId: 'Isolate' }),
      service.call('streamListen', { streamId: 'Extension' }),
    ]);
    for (const { id } of vm.isolates ?? []) {
      const { extensionRPCs = [] } = await service.call('getIsolate', { isolateId: id });
      if (extensionRPCs.includes('ext.netbridge.rules')) this.fetch(id);
    }
  }

  onEvent({ kind, isolate, extensionRPC, extensionKind }: Answer): void {
    if (!isolate) return;
    // A hot restart makes a new isolate. The last one of the two extensions means that both are there.
    if (kind === 'ServiceExtensionAdded' && extensionRPC === 'ext.netbridge.rules') this.fetch(isolate.id);
    if (kind === 'Extension' && extensionKind === 'netbridge.more') this.wake.get(isolate.id)?.();
  }

  onClose(): void {
    this.phones.delete(this.tell);
    for (const wake of this.wake.values()) wake();
  }

  private sendRules(isolateId: string, rules: MockRule[]): Promise<Answer> {
    return this.service.call('ext.netbridge.rules', { isolateId, rules: JSON.stringify(forPhone(rules)) });
  }

  private async fetch(isolateId: string): Promise<void> {
    if (this.wake.has(isolateId)) return;
    let isAwake = false;
    let wake = () => {};
    this.wake.set(isolateId, () => {
      isAwake = true;
      wake();
    });
    const report = this.report();
    try {
      await this.sendRules(isolateId, this.options.mocks.list());
      for (;;) {
        isAwake = false;
        const { lines = [] } = await this.service.call('ext.netbridge.pull', { isolateId });
        for (const line of lines) report.line(line);
        if (isAwake || lines.length) continue;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, PULL_MS);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } catch {
      // The isolate or the app is gone.
    }
    this.wake.delete(isolateId);
    report.end();
  }
}

export const newFolder = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'netbridge-dart-'));
