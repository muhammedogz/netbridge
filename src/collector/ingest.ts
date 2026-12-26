/**
 * POST /ingest: capture events from the app's processes, one JSON object per
 * line, and behind it the bytes of the bodies that it has a note of. Each is
 * recorded as it arrives, because a process keeps its request open for as long
 * as it runs (see capture/transport.ts).
 */
import type * as http from 'http';
import { asRequestBody, asResponseBody, readBody } from '../bodies';
import type { BodyNote } from '../bodies';
import { MAX_EVENT_BYTES } from '../limits';
import { processEnded, startedAt } from '../protocol';
import type { NetbridgeEvent } from '../protocol';
import { AgentReader } from './agents';
import type { MockStore } from './mocks';
import { type RequestStore, isEvent, isLast, isListen, isUnseen } from './store';

const NEWLINE = 10;

/**
 * Splits a byte stream into lines, and into the bytes that are no line: as
 * many as `onLine` wants to have of those that come behind it. A line longer
 * than `max` bytes is skipped.
 */
class LineReader {
  private pieces: Buffer[] = [];
  private length = 0;
  /** Bytes to come before the next line. */
  private behind = 0;

  constructor(
    private readonly max: number,
    private readonly onLine: (line: string) => number | undefined,
    private readonly onBehind: (bytes: Buffer) => void
  ) {}

  push(chunk: Buffer): void {
    let from = 0;
    while (from < chunk.length) {
      if (this.behind > 0) {
        const piece = chunk.subarray(from, from + this.behind);
        from += piece.length;
        this.behind -= piece.length;
        this.pieces.push(piece);
        if (this.behind === 0) this.onBehind(this.take());
        continue;
      }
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

  private take(): Buffer {
    const { pieces } = this;
    this.pieces = [];
    this.length = 0;
    return pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
  }

  /** What came since the last newline is a line of its own. */
  end(): void {
    const isLine = this.length > 0 && this.length <= this.max;
    // Decoded whole: a chunk can end in the middle of a character.
    const line = this.take();
    if (isLine) this.behind = this.onLine(line.toString('utf8')) ?? 0;
  }
}

type Note = BodyNote & { bytes: number };
/** An event as an app sends it. */
type SentEvent = NetbridgeEvent & { reqRaw?: Note; resRaw?: Note };

/** How many bytes come behind an event. */
function bytesBehind({ reqRaw, resRaw }: SentEvent): number {
  const bytes = (reqRaw?.bytes ?? 0) + (resRaw?.bytes ?? 0);
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_EVENT_BYTES ? bytes : 0;
}

/** An event with its bodies in it. Their bytes came one after the other. */
function withBodies({ reqRaw, resRaw, ...event }: SentEvent, behind: Buffer = Buffer.alloc(0)): NetbridgeEvent {
  const [sent, received] = [behind.subarray(0, reqRaw?.bytes ?? 0), behind.subarray(reqRaw?.bytes ?? 0)];
  if (reqRaw) {
    const { reqBodyTruncated = event.reqBodyTruncated, ...body } = asRequestBody(readBody({ chunks: [sent], note: reqRaw }));
    Object.assign(event, body, { reqBodyTruncated });
  }
  if (resRaw) Object.assign(event, asResponseBody(readBody({ chunks: [received], note: resRaw })));
  return event;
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
    /** The event whose bodies are on their way. */
    let last: SentEvent | undefined;
    const onLine = (line: string) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return undefined; // skip malformed lines
      }
      if (isListen(message)) onListen(message.port, message.pid);
      else if (isUnseen(message)) onUnseen(message.client);
      else if (agent) agent.read(message);
      else if (isEvent(message)) {
        const bytes = bytesBehind(message);
        if (!bytes) take(withBodies(message));
        else last = message;
        return bytes;
      }
      return undefined;
    };
    const lines = new LineReader(MAX_EVENT_BYTES, onLine, (bytes) => take(withBodies(last!, bytes)));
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
