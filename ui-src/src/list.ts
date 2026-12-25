/**
 * What each tab of the list has: which entries, what the filter leaves of
 * them, what counts as failed, their order, and how many are new.
 */
import { startedAt } from '../../src/protocol';
import { failedAlone } from './findings';
import { type FilterTerm, type Picks, activePicks, durationBounds, isFailed, matchesFilter, matchesStructured } from './filter';
import { counted } from './names';
import type { Tab } from './nav';
import type { Row, Tree } from './tree';
import type { CapturedRequest } from './types';

export const isInbound = (r: CapturedRequest) => r.source === 'inbound';

/** What can have a row in a tab. Grouped, Outgoing has each request above its calls. */
export function listedIn(tab: Tab, requests: readonly CapturedRequest[], grouped: boolean): readonly CapturedRequest[] {
  if (tab === 'requests') return requests.filter(isInbound);
  return grouped ? requests : requests.filter((r) => !isInbound(r));
}

/** What a tab counts: calls in Outgoing, where a request is only the heading of its own. */
export function countedIn(tab: Tab, entries: readonly CapturedRequest[]): readonly CapturedRequest[] {
  return tab === 'requests' ? entries : entries.filter((r) => !isInbound(r));
}

/** The calls a request made. In no order, unlike callsOf() in findings.ts: this one runs for every request on every change. */
const madeBy = (r: CapturedRequest, tree: Tree) => tree.children.get(r.id) ?? [];

/**
 * What the filter leaves. In Incoming a call that matches is enough to show
 * its request. A term that hides things (`-path:/health`) looks at the
 * request itself, or its calls would bring it back.
 */
export function matchingIn(
  tab: Tab,
  listed: readonly CapturedRequest[],
  tree: Tree,
  terms: readonly FilterTerm[],
  picks: Picks
): readonly CapturedRequest[] {
  const picked = activePicks(picks).length > 0;
  if (!picked && terms.length === 0) return listed;
  const structured = { ...picks, ...durationBounds(picks) };
  const matches = (r: CapturedRequest) => (!picked || matchesStructured(r, structured)) && matchesFilter(r, terms);
  if (tab === 'calls') return listed.filter(matches);
  const hiding = terms.filter((t) => t.negate);
  return listed.filter((r) => matches(r) || (matchesFilter(r, hiding) && madeBy(r, tree).some(matches)));
}

/** Whether an entry counts as failed in a tab: in Incoming one does with a call that failed, too. */
export function failedIn(tab: Tab, tree: Tree): (r: CapturedRequest) => boolean {
  return tab === 'calls' ? (r) => !isInbound(r) && isFailed(r) : (r) => isFailed(r) || madeBy(r, tree).some(isFailed);
}

/** Of `matching`, what has a row when only what failed is shown. In Outgoing a request that failed is there as the heading of a call that did. */
export function failedRows(tab: Tab, matching: readonly CapturedRequest[], tree: Tree): readonly CapturedRequest[] {
  const failed = matching.filter(failedIn(tab, tree));
  if (tab === 'requests' || !matching.some(isInbound)) return failed;
  const headings = new Set(failed.map((r) => r.parentId));
  return matching.filter((r) => isFailed(r) && (!isInbound(r) || headings.has(r.id)));
}

/** Where `n` stops: at what counts as failed, and in the grouped list at a request that failed on its own. */
export function stopsAt(tab: Tab, tree: Tree): (r: CapturedRequest) => boolean {
  const failed = failedIn(tab, tree);
  return (r) => failed(r) || (isInbound(r) && failedAlone(r, tree) !== '');
}

/** What an export of the rows that are shown has: the calls, or the requests with all of their calls, also those that the filter hides. */
export function exported(tab: Tab, shown: readonly CapturedRequest[], requests: readonly CapturedRequest[]): readonly CapturedRequest[] {
  if (tab === 'calls') return countedIn(tab, shown);
  const ids = new Set(shown.map((r) => r.id));
  return requests.filter((r) => ids.has(r.id) || (r.parentId && ids.has(r.parentId)));
}

/** What to call that export, or null when it would have nothing in it, or the entire session. */
export function exportLabel(tab: Tab, shown: readonly CapturedRequest[], requests: readonly CapturedRequest[]): string | null {
  const entries = exported(tab, shown, requests);
  if (entries.length === 0 || entries.length === requests.length) return null;
  return tab === 'calls' ? `only ${counted(entries.length, 'shown call')}` : `only ${counted(shown.length, 'shown request')}, with all calls`;
}

/** Ids by how long each one took, the slowest first. One that still waits counts with the time so far. */
export function slowestFirst(entries: readonly CapturedRequest[], now: number): Map<string, number> {
  const took = (r: CapturedRequest) => r.durationMs ?? (r.state === 'pending' ? now - startedAt(r) : 0);
  const sorted = [...entries].sort((a, b) => took(b) - took(a));
  return new Map(sorted.map((r, i) => [r.id, i]));
}

/**
 * Rows in the order of `ranks`, a request with its calls under it. The ranks
 * stand from when the list was sorted, so that nothing moves when a call
 * finishes; what came later is at the end. A request that is there for its
 * calls only has no rank, and goes by the slowest of those.
 */
export function ranked(rows: readonly Row[], ranks: ReadonlyMap<string, number>, tree: Tree): Row[] {
  const last = ranks.size;
  const rankOf = (r: CapturedRequest) =>
    ranks.get(r.id) ?? madeBy(r, tree).reduce((first, c) => Math.min(first, ranks.get(c.id) ?? last), last);
  const blocks: { rank: number; rows: Row[] }[] = [];
  for (const row of rows) {
    if (row.depth === 0) blocks.push({ rank: rankOf(row.r), rows: [row] });
    else blocks[blocks.length - 1]?.rows.push(row);
  }
  return blocks.sort((a, b) => a.rank - b.rank).flatMap((block) => block.rows);
}

const lastDrawn = new WeakMap<CapturedRequest, { calls: readonly CapturedRequest[]; revs: number[] }>();

/**
 * `calls` for the bars in the row of `r`, or the list that this returned the
 * last time if they are the same calls and none has changed. The tree is made
 * anew for every call that comes in, and a new list would draw the row again.
 */
export function sameCalls(r: CapturedRequest, calls: readonly CapturedRequest[]): readonly CapturedRequest[] {
  const known = lastDrawn.get(r);
  if (known?.calls.length === calls.length && calls.every((c, i) => c === known.calls[i] && c.rev === known.revs[i])) return known.calls;
  lastDrawn.set(r, { calls, revs: calls.map((c) => c.rev) });
  return calls;
}

export interface Unseen {
  count: number;
  failed: number;
}

/** More ids than this are of calls that left the buffer long ago. */
const MAX_KNOWN = 20_000;

/**
 * The rows that came in below the ones in view. `inView` is how many rows end
 * above the lower edge; from now on they are among the `known` ones. By id
 * and not by age: with a filter such as "failed" a call gets its row when it
 * ends, and one that started later can end before it.
 */
export function unseen(rows: readonly Row[], inView: number, known: Set<string>, failed: (r: CapturedRequest) => boolean): Unseen {
  if (known.size > MAX_KNOWN) {
    const kept = rows.filter(({ r }) => known.has(r.id));
    known.clear();
    for (const { r } of kept) known.add(r.id);
  }
  for (const { r } of rows.slice(0, inView)) known.add(r.id);
  const news = newRows(rows, known);
  return { count: news.length, failed: news.filter(({ r }) => failed(r)).length };
}

/** The rows that nobody saw yet. One that is only there for its calls is no news. */
export function newRows(rows: readonly Row[], known: ReadonlySet<string>): Row[] {
  return rows.filter(({ r, context }) => !context && !known.has(r.id));
}
