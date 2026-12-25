/**
 * The collector's in-memory request table. The UI keeps its copy of the
 * capture in one too, so no Node APIs here.
 */
import { DEFAULT_BUFFER_LIMIT, MAX_ENTRIES, entrySize, mergeEvent } from '../protocol';
import type { Entry, NetbridgeEvent } from '../protocol';

const PHASES = new Set(['start', 'response', 'end', 'error']);

/** True for an object that can be folded into the table. */
export function isEvent(value: unknown): value is NetbridgeEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return typeof e.id === 'string' && e.id.length > 0 && PHASES.has(e.phase as string);
}

/** A `{ kind: 'listen' }` message: an app process listens on `port`. */
export function isListen(value: unknown): value is { kind: 'listen'; pid: number; port: number } {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return (
    m.kind === 'listen' &&
    Number.isInteger(m.pid) &&
    Number.isInteger(m.port) &&
    (m.port as number) > 0 &&
    (m.port as number) < 65536
  );
}

/** Longest name of a client, in characters. */
const MAX_CLIENT_NAME = 80;

/** An `{ kind: 'unseen' }` message: the app has made a call with a client that netbridge can't see. */
export function isUnseen(value: unknown): value is { kind: 'unseen'; client: string } {
  if (!value || typeof value !== 'object') return false;
  const { kind, client } = value as Record<string, unknown>;
  return kind === 'unseen' && typeof client === 'string' && client.length > 0 && client.length <= MAX_CLIENT_NAME;
}

/** Whether an event is the last one of its call. */
export function isLast(event: NetbridgeEvent): boolean {
  return event.phase === 'end' || event.phase === 'error';
}

/** Ids of dropped calls to remember. */
const MAX_DROPPED = 20_000;

/**
 * Entries in arrival order, bounded by count and by total size: past either
 * limit the oldest go first, and among them the ones that are done, since a
 * call still open (a long stream) has more to come. The newest entry always
 * stays, however large.
 */
export class RequestStore {
  private entries = new Map<string, Entry>();
  private sizes = new Map<string, number>();
  private bytes = 0;
  /**
   * Calls whose entry went. An event still to come (also for one that was
   * given up on) would bring them back as entries with no request to show.
   */
  private dropped = new Set<string>();

  constructor(
    readonly maxBytes = DEFAULT_BUFFER_LIMIT,
    readonly maxEntries = MAX_ENTRIES
  ) {}

  /** Merge an event into its entry, then evict past the limits. False when the entry is gone. */
  record(event: NetbridgeEvent): boolean {
    if (this.dropped.has(event.id)) {
      if (isLast(event)) this.dropped.delete(event.id);
      return false;
    }
    const entry = mergeEvent(this.entries.get(event.id), event) as Entry;
    this.entries.set(event.id, entry);
    const size = entrySize(entry);
    this.bytes += size - (this.sizes.get(event.id) ?? 0);
    this.sizes.set(event.id, size);
    while (this.entries.size > 1 && (this.entries.size > this.maxEntries || this.bytes > this.maxBytes)) {
      this.evict(event.id);
    }
    return true;
  }

  private evict(newest: string): void {
    let oldest: string | undefined;
    for (const [id, entry] of this.entries) {
      if (id === newest) continue;
      oldest ??= id;
      if (entry.state === 'pending') continue;
      oldest = id;
      break;
    }
    if (oldest === undefined) return;
    const parent = this.entries.get(this.entries.get(oldest)?.parentId ?? '');
    if (parent) parent.callsDropped = (parent.callsDropped ?? 0) + 1;
    this.forget(oldest);
    this.bytes -= this.sizes.get(oldest) ?? 0;
    this.sizes.delete(oldest);
    this.entries.delete(oldest);
  }

  private forget(id: string): void {
    this.dropped.add(id);
    if (this.dropped.size > MAX_DROPPED) this.dropped.delete(this.dropped.values().next().value as string);
  }

  get(id: string): Entry | undefined {
    return this.entries.get(id);
  }

  values(): Entry[] {
    return [...this.entries.values()];
  }

  get size(): number {
    return this.entries.size;
  }

  /** Approximate retained size, see entrySize(). */
  get retainedBytes(): number {
    return this.bytes;
  }

  clear(): void {
    for (const id of this.entries.keys()) this.forget(id);
    this.entries.clear();
    this.sizes.clear();
    this.bytes = 0;
  }
}
