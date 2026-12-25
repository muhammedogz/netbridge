import { RequestStore } from '../../src/collector/store';
import { graphqlFields, inboundKind, responseSize } from '../../src/protocol';
import type { Entry, EntryState, NetbridgeEvent } from '../../src/protocol';
import type { CapturedRequest } from './types';

/** The event that makes a new entry out of one the collector sent whole. */
const PHASE: Record<EntryState, NetbridgeEvent['phase']> = { pending: 'start', done: 'end', error: 'error' };

/** Fill in what the UI derives from an entry, once: every render asks for it. */
function derive(r: CapturedRequest): void {
  r.size = r.resBody == null && r.resBodySize == null ? undefined : responseSize(r);
  if (!r.method || !r.url) return;
  const { gql, gqlErrors } = graphqlFields(r);
  r.gql = gql;
  r.gqlErrors = gqlErrors;
  r.kind = inboundKind(r);
}

/**
 * The UI's copy of the collector's request table. Fed the same events and
 * bound by the same limits, it holds the same rows, also in a tab nobody
 * looks at.
 */
export class LiveTable {
  /** Goes up when the table was emptied, or filled anew by another run of netbridge. */
  run = 0;
  private store: RequestStore;
  private lastSeq = 0;
  /** The numbers rows had before a reconnect, to keep them. */
  private seqs: ReadonlyMap<string, number> = new Map();
  private reconnected = false;

  constructor(private readonly bufferLimit?: number) {
    this.store = new RequestStore(bufferLimit);
  }

  rows(): CapturedRequest[] {
    return this.store.values() as CapturedRequest[];
  }

  /** A stream was opened. Its snapshots are the collector's table as it is now. */
  opened(): void {
    this.reconnected = true;
  }

  /**
   * A part of the collector's table; a large one comes in many. The first
   * part replaces the rows shown so far: they may be from an earlier run,
   * whose requests this netbridge can't resend or look up.
   */
  snapshot(part: readonly Entry[]): void {
    if (this.reconnected) {
      this.reconnected = false;
      const seqs = new Map(this.rows().map((r) => [r.id, r.seq]));
      const sameRun = part.some((e) => seqs.has(e.id));
      this.store = new RequestStore(this.bufferLimit);
      this.seqs = sameRun ? seqs : new Map();
      if (!sameRun) {
        this.lastSeq = 0;
        this.run++;
      }
    }
    for (const { state, ...entry } of part) this.event({ ...entry, phase: PHASE[state] ?? 'start' });
  }

  event(e: NetbridgeEvent): void {
    if (!this.store.record(e)) return;
    const r = this.store.get(e.id) as CapturedRequest;
    r.seq ??= this.seqs.get(e.id) ?? ++this.lastSeq;
    r.rev = (r.rev ?? 0) + 1;
    // Bodies come with the start (request) and the end (response) events.
    if (e.phase !== 'response') derive(r);
  }

  clear(): void {
    this.store.clear();
    this.lastSeq = 0;
    this.run++;
  }
}
