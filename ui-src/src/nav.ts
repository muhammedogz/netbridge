/**
 * Which entry is open, and where the keys and links lead from there. Each
 * tab remembers its own selection. In Incoming a call can be open inside the
 * request that made it: the request stays selected, and Esc goes back to it.
 */
import { callsOf } from './findings';
import type { Tree } from './tree';
import type { CapturedRequest } from './types';

export type Tab = 'calls' | 'requests';

export interface Nav {
  tab: Tab;
  selected: Readonly<Record<Tab, string | null>>;
  /** A call that is open inside the selected request, in Incoming. */
  inner: string | null;
  /** What was open before the selected request: it may be one of its calls, which is marked there then. */
  came: string | null;
  /** An id to open once its entry is there: from the address, or of a replay that was just sent. */
  wanted: string | null;
}

export const START: Nav = { tab: 'calls', selected: { calls: null, requests: null }, inner: null, came: null, wanted: null };

/** The id of the entry the pane shows. */
export function openId(nav: Nav): string | null {
  return (nav.tab === 'requests' && nav.inner) || nav.selected[nav.tab];
}

/** Opens an entry in its tab: a call in Outgoing, an inbound request in Incoming. */
export function goTo(nav: Nav, r: CapturedRequest): Nav {
  const selected = { ...nav.selected };
  if (r.source !== 'inbound') return { ...nav, tab: 'calls', selected: { ...selected, calls: r.id }, wanted: null };
  return { tab: 'requests', selected: { ...selected, requests: r.id }, inner: null, came: openId(nav), wanted: null };
}

/**
 * Moves to where an entry is shown: to one that was waited for, once it is
 * there, and without grouping from Outgoing to Incoming with a request, which
 * has no row in Outgoing then. To be kept: worked out anew each time, the old
 * tab would be back when the entry leaves the buffer. The same object when
 * there is nothing to move.
 */
export function arrived(nav: Nav, byId: ReadonlyMap<string, CapturedRequest>, grouped: boolean): Nav {
  const wanted = nav.wanted === null ? undefined : byId.get(nav.wanted);
  if (wanted) nav = goTo(nav, wanted);
  const { calls, requests } = nav.selected;
  if (grouped || !calls || byId.get(calls)?.source !== 'inbound') return nav;
  if (nav.tab === 'requests') return { ...nav, selected: { calls: null, requests } };
  return { ...nav, tab: 'requests', selected: { calls: null, requests: calls }, inner: null, came: null };
}

/**
 * What of it holds for the entries there are now. The oldest leave a full
 * buffer, and what was open closes with them; the tab stays. Not to be kept:
 * after a reconnect the entries come back in parts.
 */
export function settled(nav: Nav, byId: ReadonlyMap<string, CapturedRequest>, grouped: boolean, hasRequests: boolean): Nav {
  const { tab, selected, inner, came, wanted } = arrived(nav, byId, grouped);
  const held = (id: string | null) => (id !== null && byId.has(id) ? id : null);
  const requests = held(selected.requests);
  return { tab: hasRequests ? tab : 'calls', selected: { calls: held(selected.calls), requests }, inner: requests && held(inner), came, wanted };
}

/** To a replay, unless something else was opened since `from`, when it was sent, or that was closed. */
export function toReplay(nav: Nav, from: Nav, id: string): Nav {
  const same = nav.tab === from.tab && openId(nav) === openId(from) && nav.wanted === from.wanted;
  return same ? { ...nav, wanted: id } : nav;
}

const select = (nav: Nav, id: string | null): Nav => ({
  ...nav,
  selected: { ...nav.selected, [nav.tab]: id },
  // From a call inside it, a click on the row of the request leads back there, too.
  ...(nav.tab === 'requests' && { inner: null, came: nav.inner }),
  wanted: null,
});

/** A click on a row. The one that is open closes; from a call inside it, a request comes back first. */
export function click(nav: Nav, id: string): Nav {
  return select(nav, openId(nav) === id ? null : id);
}

/** A call of the open request, from its waterfall. In Incoming the request stays selected. */
export function openCall(nav: Nav, id: string): Nav {
  return nav.tab === 'requests' ? { ...nav, inner: id, wanted: null } : select(nav, id);
}

export function switchTo(nav: Nav, tab: Tab): Nav {
  return { ...nav, tab, wanted: null };
}

/** Esc, and the close button: from a call inside a request to the request, or else to the list. */
export function back(nav: Nav): Nav {
  return nav.tab === 'requests' && nav.inner ? { ...nav, inner: null, came: nav.inner, wanted: null } : select(nav, null);
}

/** How the pane of a request was left: the explanation that is open, and how far it was scrolled. */
export interface Left {
  /** The request. */
  of: string;
  open: string | null;
  top: number;
}

/** That of the entry on screen. It stays while calls `inside` the request are visited; any other entry starts anew. */
export function leftOf(known: Left | null, id: string, inside: boolean): Left {
  return known && (inside || known.of === id) ? known : { of: id, open: null, top: 0 };
}

/** What ↑ ↓ walk: the rows of the list, or the calls of the request that the open call is inside of. */
export function walked(
  nav: Nav,
  rows: readonly CapturedRequest[],
  tree: Tree,
  byId: ReadonlyMap<string, CapturedRequest>
): readonly CapturedRequest[] {
  const request = nav.tab === 'requests' && nav.inner && nav.selected.requests ? byId.get(nav.selected.requests) : undefined;
  return request ? callsOf(request, tree) : rows;
}

/** Which way a key walks. In the pane the arrows scroll it, as they do in any page. */
export function stepOf(key: string, inPane: boolean): 1 | -1 | 0 {
  if (key === 'j' || (key === 'ArrowDown' && !inPane)) return 1;
  return key === 'k' || (key === 'ArrowUp' && !inPane) ? -1 : 0;
}

/**
 * `step` rows further. With nothing open it starts at the first of the rows
 * that are `inView`, or going up at the last one, rather than far from there.
 */
export function walk(nav: Nav, among: readonly CapturedRequest[], step: 1 | -1, inView: readonly string[] = []): Nav {
  if (among.length === 0) return nav;
  const indexOf = (id: string | null | undefined) => among.findIndex((r) => r.id === id);
  const at = indexOf(openId(nav));
  const seen = indexOf(inView.at(step > 0 ? 0 : -1));
  const to = at < 0 ? (seen >= 0 ? seen : step > 0 ? 0 : among.length - 1) : Math.min(among.length - 1, Math.max(0, at + step));
  return moved(nav, among[to].id);
}

/** The next one that failed, and after the last one the first again. */
export function toNextFailed(nav: Nav, among: readonly CapturedRequest[], failed: (r: CapturedRequest) => boolean): Nav {
  const at = among.findIndex((r) => r.id === openId(nav));
  const next = among.find((r, i) => i > at && failed(r)) ?? among.find(failed);
  return next && next.id !== openId(nav) ? moved(nav, next.id) : nav;
}

const moved = (nav: Nav, id: string): Nav => (nav.tab === 'requests' && nav.inner ? openCall(nav, id) : select(nav, id));
