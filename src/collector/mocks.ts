/**
 * Mock rules, collector side: the rule list, the `--mocks` file it is saved
 * to, the stream that keeps every app process's copy current, and the
 * /__mock endpoint that answers http-module calls a rule mocks.
 */
import * as fs from 'fs';
import type * as http from 'http';
import { mockedBody } from '../charset';
import { losslessJson } from '../json';
import { normalizeMockRule, normalizeMockRules } from '../protocol';
import type { MockRule } from '../protocol';
import { say } from '../say';

/** How often the --mocks file is read again, to pick up edits. */
const WATCH_MS = 1000;

/**
 * A rule as written to the file. A JSON body goes in as JSON, the way one
 * would write it by hand, unless that would change more than its whitespace.
 */
function forFile(rule: MockRule): unknown {
  const { response } = rule;
  if (!response?.body || response.bodyEncoding || !/\bjson\b/i.test(String(response.headers?.['content-type']))) return rule;
  const value = losslessJson(response.body);
  return value && typeof value === 'object' ? { ...rule, response: { ...response, body: value } } : rule;
}

/** The rules as an agent needs them: what a rule answers with is for the collector to send. */
function forAgents(rules: MockRule[]): unknown[] {
  return rules.map((rule) => (rule.response ? { ...rule, response: { status: rule.response.status } } : rule));
}

const lineOf = (rules: unknown[]): string => `${JSON.stringify(rules)}\n`;

export class MockStore {
  private rules: MockRule[] = [];
  /** What the file held when it was last read or written. */
  private saved: string | undefined;
  /** The open streams, and whether they are those of agents. */
  private streams = new Map<http.ServerResponse, boolean>();
  private listeners: ((rules: MockRule[]) => void)[] = [];

  /** Loads `file` when it exists; throws a readable error when it is invalid. */
  constructor(private readonly file?: string) {
    const error = this.reload();
    if (error) throw new Error(error);
  }

  /** Apply edits made to the file from now on. */
  watch(): void {
    if (!this.file) return;
    let reported: string | undefined;
    // Compares the text: a watcher takes a moment to start, and misses what
    // is written meanwhile.
    const timer = setInterval(() => {
      const before = this.rules;
      const error = this.reload();
      if (error && error !== reported) say(`[netbridge] ${error}`);
      reported = error;
      if (this.rules !== before) this.publish();
    }, WATCH_MS);
    timer.unref();
  }

  /** Take over the file's rules if someone else changed it. Returns what is wrong with it. */
  private reload(): string | undefined {
    const { file } = this;
    if (!file) return undefined;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : `can't read ${file}: ${(err as Error).message}`;
    }
    if (text === this.saved) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      return `mocks file ${file} is not valid JSON: ${(err as Error).message}`;
    }
    const rules = normalizeMockRules(raw);
    if (typeof rules === 'string') return `mocks file ${file}: ${rules}`;
    this.saved = text;
    this.rules = rules;
    return undefined;
  }

  list(): MockRule[] {
    return this.rules;
  }

  get(id: string): MockRule | undefined {
    return this.rules.find((r) => r.id === id);
  }

  /** Called with the new list after every change. */
  onChange(listener: (rules: MockRule[]) => void): void {
    this.listeners.push(listener);
  }

  // Every change starts from the file as it is now, so that saving never
  // undoes an edit made there; one that broke the file has to be fixed first.

  replace(raw: unknown): MockRule[] | string {
    const rules = normalizeMockRules(raw);
    if (typeof rules === 'string') return rules;
    const error = this.reload();
    if (error) return error;
    this.rules = rules;
    this.changed();
    return rules;
  }

  /** Add a rule, or replace the one with the same id. */
  upsert(raw: unknown): MockRule | string {
    const error = this.reload();
    if (error) return error;
    const rule = normalizeMockRule(raw, this.freshId());
    if (typeof rule === 'string') return rule;
    const idx = this.rules.findIndex((r) => r.id === rule.id);
    this.rules = idx >= 0 ? this.rules.map((r, i) => (i === idx ? rule : r)) : [...this.rules, rule];
    this.changed();
    return rule;
  }

  /** False when there is no such rule; a string is an error. */
  remove(id: string): boolean | string {
    const error = this.reload();
    if (error) return error;
    const next = this.rules.filter((r) => r.id !== id);
    if (next.length === this.rules.length) return false;
    this.rules = next;
    this.changed();
    return true;
  }

  private freshId(): string {
    let n = this.rules.length + 1;
    while (this.rules.some((r) => r.id === `m${n}`)) n += 1;
    return `m${n}`;
  }

  private changed(): void {
    if (this.file) {
      try {
        const text = `${JSON.stringify(this.rules.map(forFile), null, 2)}\n`;
        fs.writeFileSync(this.file, text);
        this.saved = text;
      } catch (err) {
        say(`[netbridge] could not save mocks to ${this.file}: ${(err as Error).message}`);
      }
    }
    this.publish();
  }

  /** Tell the app's processes and the UI. */
  private publish(): void {
    const line = lineOf(this.rules);
    const short = lineOf(forAgents(this.rules));
    for (const [res, isAgent] of this.streams) {
      try {
        res.write(isAgent ? short : line);
      } catch {
        this.streams.delete(res);
      }
    }
    for (const listener of this.listeners) listener(this.rules);
  }

  /** NDJSON stream for the app processes: the full list now and on every change. */
  subscribe(req: http.IncomingMessage, res: http.ServerResponse, isAgent = false): void {
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
    res.write(lineOf(isAgent ? forAgents(this.rules) : this.rules));
    this.streams.set(res, isAgent);
    const drop = () => this.streams.delete(res);
    req.on('close', drop);
    res.on('error', drop);
  }

  /**
   * Answer an http-module call that a rule mocks (see capture/http.ts). A
   * fail rule's call is held open: the app process destroys it with the
   * rule's error after the delay.
   */
  serve(id: string, req: http.IncomingMessage, res: http.ServerResponse): void {
    const rule = this.get(id);
    let timer: NodeJS.Timeout | undefined;
    res.on('close', () => clearTimeout(timer));
    if (rule?.fail) {
      req.resume();
      // Safety net in case the app process never cuts the call.
      timer = setTimeout(() => res.destroy(), (rule.delayMs ?? 0) + 30_000);
      return;
    }
    const response = rule?.response;
    const send = () => {
      if (res.destroyed) return;
      if (!response) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `netbridge mock rule ${id} no longer exists` }));
        return;
      }
      try {
        const { bytes, headers } = mockedBody(response);
        res.writeHead(response.status, headers);
        res.end(bytes);
      } catch {
        // A rule that Node can't send (it runs inside a timer here, where a
        // throw would take the collector down): cut the call instead.
        res.destroy();
      }
    };
    // Not before the request is all there: an answer ends the connection, and
    // a client that is still uploading takes that for a failure.
    req.resume().on('end', () => {
      if (rule?.delayMs) timer = setTimeout(send, rule.delayMs);
      else send();
    });
  }
}
