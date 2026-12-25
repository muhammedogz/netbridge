/**
 * POST /ingest: capture events from the app's processes, one JSON object per
 * line. Each is recorded as it arrives, because a process keeps its request
 * open for as long as it runs (see capture/transport.ts).
 */
import type * as http from 'http';
import { MAX_EVENT_BYTES } from '../limits';
import { processEnded, startedAt } from '../protocol';
import type { NetbridgeEvent } from '../protocol';
import { AgentReader } from './agents';
import type { MockStore } from './mocks';
import { type RequestStore, isEvent, isLast, isListen, isUnseen } from './store';

const NEWLINE = 10;

/** Splits a byte stream into lines. One longer than `max` bytes is skipped. */
class LineReader {
  private pieces: Buffer[] = [];
  private length = 0;

  constructor(
    private readonly max: number,
    private readonly onLine: (line: string) => void
  ) {}

  push(chunk: Buffer): void {
    let from = 0;
    for (;;) {
      const to = chunk.indexOf(NEWLINE, from);
      this.add(chunk.subarray(from, to < 0 ? undefined : to));
      if (to < 0) return;
      this.end();
      from = to + 1;
    }
  }

  private add(piece: Buffer): void {
    this.length += piece.length;
    if (this.length > this.max) this.pieces = [];
    else this.pieces.push(piece);
  }

  /** What came since the last newline is a line of its own. */
  end(): void {
    const { pieces, length } = this;
    this.pieces = [];
    this.length = 0;
    // Decoded whole: a chunk can end in the middle of a character.
    if (length > 0 && length <= this.max) this.onLine(Buffer.concat(pieces).toString('utf8'));
  }
}

export interface IngestOptions {
  store: RequestStore;
  mocks: MockStore;
  /** Where netbridge was started. */
  cwd: string;
  record: (event: NetbridgeEvent) => void;
  onListen: (port: number, pid: number) => void;
  onUnseen: (client: string) => void;
}

export class Ingest {
  /** Requests of the processes that are still running. */
  private live = new Set<http.IncomingMessage>();
  private onIdle: (() => void)[] = [];

  constructor(private readonly options: IngestOptions) {}

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const { record, onListen, onUnseen, mocks, cwd } = this.options;
    const open = new Set<string>();
    const take = (event: NetbridgeEvent) => {
      if (isLast(event)) open.delete(event.id);
      else open.add(event.id);
      record(event);
    };
    // Agents get by with one connection: they read the mock rules from the answer.
    const agent = req.headers['x-netbridge-agent'] ? new AgentReader(take, cwd) : undefined;
    if (agent) mocks.subscribe(req, res, true);
    const lines = new LineReader(MAX_EVENT_BYTES, (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return; // skip malformed lines
      }
      if (isListen(message)) onListen(message.port, message.pid);
      else if (isUnseen(message)) onUnseen(message.client);
      else if (agent) agent.read(message);
      else if (isEvent(message)) take(message);
    });
    req.on('data', (chunk: Buffer) => lines.push(chunk));
    req.on('end', () => {
      lines.end();
      if (!agent) res.writeHead(204);
      res.end();
    });
    req.on('error', () => {});

    if (req.headers['x-netbridge-live'] !== '1') return;
    this.live.add(req);
    req.on('close', () => {
      this.live.delete(req);
      agent?.close();
      this.giveUp(open);
      if (this.live.size > 0) return;
      for (const done of this.onIdle.splice(0)) done();
    });
  }

  /** The process is gone: whatever it had open won't finish anymore. */
  private giveUp(ids: Iterable<string>): void {
    const { store, record } = this.options;
    const ts = Date.now();
    for (const id of ids) {
      const entry = store.get(id);
      if (entry?.state !== 'pending') continue;
      const { pid, source, method, url } = entry;
      record({ id, ts, pid, source, method, url, durationMs: ts - startedAt(entry), ...processEnded(entry) });
    }
  }

  /** Resolves once every process is gone and its last events are in. */
  idle(): Promise<void> {
    if (this.live.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.onIdle.push(resolve));
  }
}
