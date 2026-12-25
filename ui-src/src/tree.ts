/**
 * Call trees in the UI: which outbound calls each inbound request made, which
 * of them repeat, the line of code that tells a call apart, and the row order
 * that shows each call under its request.
 */
import { callKey, codePlace } from '../../src/protocol';
import type { CodeLine } from '../../src/protocol';
import type { CapturedRequest } from './types';

export interface Tree {
  /** Inbound id → the calls made while handling it, in arrival order. */
  children: Map<string, CapturedRequest[]>;
  /** Call id → the equal calls that went out under the same parent, itself included (≥ 2). */
  repeats: Map<string, CapturedRequest[]>;
  /** Functions that are called from several places, such as the app's own wrapper around fetch. */
  helpers: ReadonlySet<string>;
}

// The tree is rebuilt on every published frame. Entries are updated in place,
// so a key is reused while the method, url and body it was made from stand.
const keys = new WeakMap<CapturedRequest, { method: string; url: string; body?: string; size?: number; key: string }>();

function cachedKey(r: CapturedRequest): string {
  const hit = keys.get(r);
  if (hit && hit.body === r.reqBody && hit.size === r.reqBodySize && hit.url === r.url && hit.method === r.method) return hit.key;
  const key = callKey(r);
  keys.set(r, { method: r.method, url: r.url, body: r.reqBody, size: r.reqBodySize, key });
  return key;
}

/** A line of code, and the function it is in, which stays the same when an edit moves the line. */
interface Level {
  place: string;
  fn: string;
}

// The same goes for the lines of code, which never change once they are known.
const levels = new WeakMap<CodeLine[], Level[]>();

function levelsOf(stack: CodeLine[]): Level[] {
  let known = levels.get(stack);
  if (!known) {
    known = stack.map((line) => {
      const place = codePlace(line);
      return { place, fn: line.name ? `${line.file} ${line.name}` : place };
    });
    levels.set(stack, known);
  }
  return known;
}

function findHelpers(requests: readonly CapturedRequest[]): Set<string> {
  /** Function → the one that calls it, and the line that does so in each inbound request. */
  const callers = new Map<string, { fn: string; places: Map<string | number, string> }>();
  const helpers = new Set<string>();
  for (const { stack, parentId, pid } of requests) {
    if (!stack) continue;
    // Outside of any request, those of one process go together. After an edit it is another one.
    const run = parentId ?? pid;
    const at = levelsOf(stack);
    for (let i = 0; i < at.length - 1; i++) {
      const { fn } = at[i];
      if (helpers.has(fn)) continue;
      const by = at[i + 1];
      const known = callers.get(fn);
      const place = known?.places.get(run);
      if (!known) callers.set(fn, { fn: by.fn, places: new Map([[run, by.place]]) });
      // Another line of the same function is the same one after an edit, unless both ran in one request.
      else if (known.fn !== by.fn || (place !== undefined && place !== by.place)) helpers.add(fn);
      else known.places.set(run, by.place);
    }
  }
  return helpers;
}

/**
 * The line of code to show for a call where there is room for one: the closest
 * to it that is not in a helper. Every call of an app can be made by the same
 * line of its API client, and that one would tell nothing.
 */
export function madeAt({ stack }: CapturedRequest, tree: Tree): CodeLine | undefined {
  if (!stack) return undefined;
  const at = levelsOf(stack).findIndex(({ fn }) => !tree.helpers.has(fn));
  return stack[at < 0 ? stack.length - 1 : at];
}

/**
 * The lines that equal calls are made from. One line, see madeAt(), if they
 * all took the same way there, as in a loop. If not, the innermost lines at
 * which the ways part: a helper that all of them go through tells nothing.
 */
export function placesOfAll(calls: readonly CapturedRequest[], tree: Tree): string[] {
  const known = calls.filter((c) => c.stack?.length);
  const ways = known.map((c) => (c.stack ?? []).map((line) => codePlace(line)));
  const deepest = Math.max(0, ...ways.map((way) => way.length));
  for (let i = 0; i < deepest; i++) {
    // One that ends here is told apart by its last line.
    if (ways.some((way) => way[i] !== ways[0][i])) return [...new Set(ways.map((way) => way[i] ?? way[way.length - 1]))];
  }
  const line = known[0] && madeAt(known[0], tree);
  return line ? [codePlace(line)] : [];
}

/**
 * `key` tells calls apart for the repeat count; the default reads the request
 * body, entries from a summary list carry a precomputed one.
 */
export function buildTree(
  requests: readonly CapturedRequest[],
  key: (r: CapturedRequest) => string = cachedKey
): Tree {
  const children = new Map<string, CapturedRequest[]>();
  for (const r of requests) {
    if (!r.parentId) continue;
    let list = children.get(r.parentId);
    if (!list) children.set(r.parentId, (list = []));
    list.push(r);
  }
  const repeats = new Map<string, CapturedRequest[]>();
  for (const list of children.values()) {
    if (list.length < 2) continue;
    const byKey = new Map<string, CapturedRequest[]>();
    for (const c of list) {
      if (c.source === 'cache') continue; // it did not go out again
      const k = key(c);
      let same = byKey.get(k);
      if (!same) byKey.set(k, (same = []));
      same.push(c);
    }
    for (const same of byKey.values()) {
      if (same.length > 1) for (const c of same) repeats.set(c.id, same);
    }
  }
  return { children, repeats, helpers: findHelpers(requests) };
}

export interface Row {
  r: CapturedRequest;
  /** 1 for a call shown under its inbound request. */
  depth: 0 | 1;
  /** An inbound request the filter hides, shown for the calls that match under it. */
  context?: true;
  /** How many calls match the filter in a request that is folded, where not all of it does. */
  inside?: number;
}

/**
 * Rows in arrival order. Grouped, each inbound request is followed by its
 * calls (unless collapsed), and one that is filtered out is there as context
 * when a call of it is not. A call whose request is gone from `all` stays at
 * its own place. Flat, every entry is a row of its own.
 */
export function toRows(
  all: readonly CapturedRequest[],
  filtered: readonly CapturedRequest[],
  tree: Tree,
  grouped: boolean,
  collapsed: ReadonlySet<string>
): Row[] {
  if (!grouped) return filtered.map((r) => ({ r, depth: 0 }));
  const matching = new Set(filtered.map((r) => r.id));
  const parents = new Set(all.filter((r) => r.source === 'inbound').map((r) => r.id));
  const rows: Row[] = [];
  for (const r of all) {
    if (r.parentId && parents.has(r.parentId)) continue;
    const matches = matching.has(r.id);
    const calls = (r.source === 'inbound' && tree.children.get(r.id)) || [];
    const found = calls.filter((c) => matching.has(c.id));
    if (!matches && found.length === 0) continue;
    const row: Row = { r, depth: 0 };
    if (!matches) row.context = true;
    rows.push(row);
    if (!collapsed.has(r.id)) for (const c of found) rows.push({ r: c, depth: 1 });
    else if (found.length > 0 && (!matches || found.length < calls.length)) row.inside = found.length;
  }
  return rows;
}
