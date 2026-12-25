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
 * looks at. While it is paused, rows() leaves out what came in since.
 */
export class LiveTable {
  /** Goes up when the table was emptied, or filled anew by another run of netbridge. */
  run = 0;
  private store: RequestStore;
  private lastSeq = 0;
  /** The numbers rows had before a reconnect, to keep them. */
  private seqs: ReadonlyMap<string, number> = new Map();
  private reconnected = false;
  /** What a paused list shows, also when the buffer has dropped it since. Null while it isn't paused. */
  private shown: Map<string, CapturedRequest> | null = null;
  /** Ids that a paused list shows although they are new, with the calls of those that are requests. */
  private asked = new Set<string>();
  /** Entries that were sent again while the list is paused, and whose replay isn't there yet. */
  private resent = new Set<string>();

  constructor(private readonly bufferLimit?: number) {
    this.store = new RequestStore(bufferLimit);
  }

  rows(): CapturedRequest[] {
    return this.shown ? [...this.shown.values()].sort((a, b) => a.seq - b.seq) : this.all();
  }

  /** How many entries came in since the list was paused and aren't shown. Null while it isn't paused. */
  waiting(): number | null {
    const { shown } = this;
    return shown && this.all().filter((r) => !shown.has(r.id)).length;
  }

  /** From now on rows() has only what it has now. Those entries still change. */
  pause(): void {
    this.shown ??= new Map(this.all().map((r) => [r.id, r]));
  }

  resume(): void {
    this.shown = null;
    this.asked.clear();
    this.resent.clear();
    for (const r of this.all()) r.callsWait = undefined;
  }

  /** Shows an entry in a paused list as well, now or once it comes in: with the request it belongs to, and all calls of that. */
  ask(id: string): void {
    if (!this.shown) return;
    this.asked.add(id);
    const parentId = this.store.get(id)?.parentId;
    if (parentId) this.asked.add(parentId);
    for (const r of this.all()) if (this.isAsked(r)) this.shown.set(r.id, r);
  }

  /** The same for the replay of an entry that is being sent again. Its id is known only once it was answered. */
  askReplayOf(id: string): void {
    if (this.shown) this.resent.add(id);
  }

  private all(): CapturedRequest[] {
    return this.store.values() as CapturedRequest[];
  }

  private isAsked(r: CapturedRequest): boolean {
    return this.asked.has(r.id) || (!!r.parentId && this.asked.has(r.parentId));
  }

  /** Finds out whether a paused list shows an entry that came in or changed. */
  private sift(r: CapturedRequest): void {
    if (!this.shown) return;
    if (r.source === 'replay' && r.replayOf && this.resent.delete(r.replayOf)) this.asked.add(r.id);
    if (this.asked.has(r.id)) this.ask(r.id);
    else if (this.shown.has(r.id) || this.isAsked(r)) this.shown.set(r.id, r);
    else {
      const parent = r.parentId && (this.store.get(r.parentId) as CapturedRequest | undefined);
      if (parent) parent.callsWait = true;
    }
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
      const seqs = new Map(this.all().map((r) => [r.id, r.seq]));
      const sameRun = part.some((e) => seqs.has(e.id));
      this.store = new RequestStore(this.bufferLimit);
      this.seqs = sameRun ? seqs : new Map();
      if (!sameRun) {
        this.lastSeq = 0;
        this.run++;
        this.resume();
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
    this.sift(r);
  }

  /** A paused list stays paused. */
  clear(): void {
    this.store.clear();
    this.shown?.clear();
    this.asked.clear();
    this.lastSeq = 0;
    this.run++;
  }
}
