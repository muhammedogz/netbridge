import { type MouseEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { failedAlone, findings } from '../findings';
import { isFailed } from '../filter';
import { isInbound, newRows, sameCalls, unseen } from '../list';
import { counted } from '../names';
import type { Tab } from '../nav';
import { drawnRange, type InView, keptTop, rowsAbove, shownTop, wholeRows } from '../scroll';
import { useSettings } from '../settings';
import { type Row, type Tree, madeAt } from '../tree';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { type CallsNote, ListRow } from './ListRow';
import { endOfAll } from './TimeBar';

/** Where a tab's list stood. It outlives the list itself, which goes when the other tab shows. */
export interface Place {
  inView: InView;
  /** The rows that all of was in view. */
  whole: readonly string[];
  /** Whether it follows new rows: it was at its end, with nothing open. */
  stick: boolean;
  /** The selection that was last brought into view. */
  shown: string | null;
  /** The ids of rows that are no news, see unseen(). */
  known: Set<string>;
  /** The view that `known` is for: another filter shows other rows, but no new ones. */
  view: string;
}

export const newPlace = (): Place => ({ inView: { ids: [], offset: 0 }, whole: [], stick: true, shown: null, known: new Set(), view: '' });

/** Rows rendered beyond the viewport on each side, so fast scrolls don't flash. */
const OVERSCAN = 20;

/** Whether the list is scrolled to its end, give or take two rows. */
const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 60;

const NO_CALLS: readonly CapturedRequest[] = [];
const NO_NEWS = { count: 0, failed: 0 };
/** As long as `tr.fresh` in styles.css lights up. */
const FRESH_MS = 600;

/** Stands in for the rows outside the rendered window. */
function Spacer({ height }: { height: number }) {
  return (
    <tr className="spacer" style={{ height }} aria-hidden>
      <td />
    </tr>
  );
}

/** What a request's row says of its calls: how many, and what is worth a look. */
function callsNote(r: CapturedRequest, tree: Tree, folded: boolean): CallsNote {
  const calls = tree.children.get(r.id) ?? NO_CALLS;
  const cached = calls.filter((c) => c.cache).length;
  return {
    text: [counted(calls.length, 'call'), cached > 0 && `${cached} cached`, ...findings(r, tree).map((f) => f.text)]
      .filter(Boolean)
      .join(' · '),
    // The status of a request that failed says enough, unless its calls are folded away.
    failed: folded || !isFailed(r) ? calls.filter(isFailed).length : 0,
    alone: failedAlone(r, tree),
  };
}

interface Props {
  tab: Tab;
  rows: readonly Row[];
  tree: Tree;
  /** Every entry by id, to find the request a call was made for. */
  byId: ReadonlyMap<string, CapturedRequest>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  grouped: boolean;
  collapsed: ReadonlySet<string>;
  onToggleCollapsed: (id: string) => void;
  sorted: boolean;
  onSort: (on: boolean) => void;
  place: Place;
  /** Changes with whatever chooses the rows: the filter, the order, the grouping. */
  view: string;
  /** What counts as failed in this tab. */
  failed: (r: CapturedRequest) => boolean;
  /** The entry whose menu is open. */
  menuFor: string | null;
  onMenu: (id: string, x: number, y: number) => void;
  /** The menu of what is open, for a key. */
  onOpenMenu: () => void;
  /** Instead of the rows, or under them. */
  children?: ReactNode;
  /** Below the list, where it doesn't scroll. */
  foot?: ReactNode;
}

/**
 * The list of a tab. Only the rows in view (plus OVERSCAN) are in the DOM, so
 * a full buffer of thousands of requests scrolls and updates like a short one.
 */
export function RequestTable({
  tab,
  rows,
  tree,
  byId,
  selectedId,
  onSelect,
  grouped,
  collapsed,
  onToggleCollapsed,
  sorted,
  onSort,
  place: at,
  view,
  failed,
  menuFor,
  onMenu,
  onOpenMenu,
  children,
  foot,
}: Props) {
  const { rowHeight, sizeColumn, timeBar } = useSettings();
  const requests = tab === 'requests';
  const listRef = useRef<HTMLElement>(null);
  const [port, setPort] = useState({ top: 0, height: 800 });
  const [news, setNews] = useState(NO_NEWS);
  /** The ids of the rows that came in last. */
  const [fresh, setFresh] = useState<ReadonlySet<string> | null>(null);
  const foldsRef = useRef(collapsed);
  /** Where the list goes with the next change of its rows, rather than to stay. */
  const goRef = useRef<'top' | 'end' | null>(null);
  const open = selectedId !== null;

  /** Takes in what is on screen now. */
  const look = () => {
    const el = listRef.current;
    if (!el || el.clientHeight === 0) return;
    const { scrollTop: top, clientHeight: height } = el;
    const first = Math.floor(top / rowHeight);
    at.inView = {
      ids: rows.slice(first, first + Math.ceil(height / rowHeight) + 1).map((row) => row.r.id),
      offset: top - first * rowHeight,
    };
    at.whole = wholeRows(rows, top, height, rowHeight).map((row) => row.r.id);
    setPort((v) => (v.top === top && v.height === height ? v : { top, height }));
    if (at.view !== view) {
      at.view = view;
      at.known = new Set(rows.map((row) => row.r.id));
      // What is folded away is no news once it is unfolded.
      for (const id of collapsed) for (const c of tree.children.get(id) ?? NO_CALLS) at.known.add(c.id);
    }
    const { count, failed: bad } = unseen(rows, rowsAbove(top + height, rowHeight), at.known, failed);
    setNews((n) => (n.count === count && n.failed === bad ? n : { count, failed: bad }));
  };

  /** After the rows or the size of the list changed. `still`: leave the first row where it is, whatever is open. */
  const place = (still = false) => {
    const el = listRef.current;
    if (!el) return;
    if (el.clientHeight === 0) {
      // On a narrow screen the open call covers the list, which comes back to where it was.
      if (at.inView.ids.length > 0) at.stick = false;
      return;
    }
    if (goRef.current === 'top') {
      el.scrollTop = 0;
    } else if (goRef.current === 'end' || (at.stick && !open && !sorted)) {
      el.scrollTop = el.scrollHeight;
    } else {
      // Rows can come in between, too: with a filter such as "failed" a call gets its row when it ends.
      const seen = selectedId !== null && at.inView.ids.includes(selectedId);
      const reading = seen ? selectedId : el.querySelector<HTMLElement>('tr[data-id]:hover')?.dataset.id;
      const top = keptTop(rows.map((row) => row.r.id), at.inView, still ? null : (reading ?? null), rowHeight);
      if (top !== undefined) el.scrollTop = top;
    }
    goRef.current = null;
    // Rows that came in below an open call may have left the end far away.
    at.stick = atEnd(el);
    look();
  };

  /** Brings a row into view. */
  const show = (idx: number) => {
    const el = listRef.current;
    if (!el) return;
    const top = shownTop(idx, el.scrollTop, el.clientHeight, rowHeight);
    if (top === undefined) return;
    el.scrollTop = top;
    at.stick = false;
    look();
  };

  /** Another height, also for the button about new rows: the open row doesn't end up below the edge. */
  const resized = () => {
    const seen = selectedId !== null && at.whole.includes(selectedId);
    place(true);
    if (seen && listRef.current?.clientHeight) show(rows.findIndex((row) => row.r.id === selectedId));
  };
  const resizedRef = useRef(resized);
  resizedRef.current = resized;

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => resizedRef.current());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Follow new rows while the user is at the bottom and has no call open. If
  // not, what they are looking at stays put when rows above it come (the list
  // is grouped) or go (the buffer is full): the open call if it is in view,
  // or the row under the pointer. Around a fold it is the first row, so the
  // caret stays under the pointer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run whenever the rows change
  useLayoutEffect(() => {
    place(foldsRef.current !== collapsed);
    foldsRef.current = collapsed;
  }, [rows, rowHeight]);

  // A selection made elsewhere (a link in the detail pane) scrolls into view,
  // once its row is there: the page may have been opened with it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only on a new selection, or until its row shows up
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || el.clientHeight === 0 || at.shown === selectedId) return;
    const idx = selectedId ? rows.findIndex((row) => row.r.id === selectedId) : -1;
    if (idx < 0 && selectedId) return;
    at.shown = selectedId;
    if (idx >= 0) show(idx);
  }, [selectedId, rows]);

  useEffect(() => {
    if (!fresh) return;
    const t = setTimeout(() => setFresh(null), FRESH_MS);
    return () => clearTimeout(t);
  }, [fresh]);

  const sort = () => {
    // Back in the order they came, the newest rows are at the end, and so was the list.
    if (!sorted) goRef.current = 'top';
    else if (!open) goRef.current = 'end';
    onSort(!sorted);
  };

  const toNewest = () => {
    const el = listRef.current;
    if (!el) return;
    setFresh(new Set(newRows(rows, at.known).map((row) => row.r.id)));
    goRef.current = 'end';
    if (sorted) onSort(false);
    else place();
    el.focus({ preventScroll: true });
  };

  const openMenu = (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('tr[data-id]');
    if (e.button !== 2 && open) {
      e.preventDefault();
      onOpenMenu();
    } else if (row?.dataset.id) {
      e.preventDefault();
      const box = row.getBoundingClientRect();
      onMenu(row.dataset.id, e.button === 2 ? e.clientX : box.left + 60, e.button === 2 ? e.clientY : box.bottom);
    }
  };

  const { start, end } = drawnRange(rows.length, port.top, port.height, rowHeight, OVERSCAN);
  const drawn = rows.slice(start, end);
  const callsOf = (r: CapturedRequest) => tree.children.get(r.id) ?? NO_CALLS;
  const parentOf = (r: CapturedRequest) => (r.parentId ? byId.get(r.parentId) : undefined);
  const now = useNow(
    drawn.some(({ r }) => r.state === 'pending' || (timeBar && isInbound(r) && callsOf(r).some((c) => c.state === 'pending')))
  );
  const openCall = selectedId ? byId.get(selectedId) : undefined;

  /** The bars next to the time of a row, worked out for the rows in view only. */
  const barsFor = (r: CapturedRequest) => {
    const parent = isInbound(r) ? r : parentOf(r);
    if (!parent) return { bars: NO_CALLS };
    const calls = callsOf(parent);
    return { bars: sameCalls(r, parent === r ? calls : [r]), barsOf: parent, barsEnd: endOfAll(parent, calls, now) };
  };

  return (
    <div className="list-box">
      <section
        id="list"
        ref={listRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take focus for the keyboard to scroll it
        tabIndex={0}
        aria-label={`${tab}: ↑ ↓ to move, m for a menu, ? for all keys`}
        onContextMenu={openMenu}
        onScroll={() => {
          const el = listRef.current;
          if (!el || el.clientHeight === 0) return;
          at.stick = atEnd(el);
          look();
        }}
      >
        <table className={tab} aria-label={tab} aria-rowcount={rows.length + 1}>
          <thead>
            <tr>
              <th className="c-status">Status</th>
              <th className="c-method">Method</th>
              <th className="c-time" aria-sort={sorted ? 'descending' : undefined}>
                <button type="button" title={sorted ? 'back to the order they came in' : 'slowest first'} onClick={sort}>
                  Time{sorted && <span aria-hidden> ↓</span>}
                </button>
              </th>
              {timeBar && (
                <th className="c-bar">
                  <span className="sr-only">{requests ? 'when its calls ran' : 'when it ran within its request'}</span>
                </th>
              )}
              <th className="c-name">{requests ? 'Request' : 'Name'}</th>
              {requests ? (
                <th className="c-calls">Calls</th>
              ) : (
                <>
                  {sizeColumn && <th className="c-size">Size</th>}
                  <th className="c-request" title="what the server was answering when it made the call">
                    Request
                  </th>
                  <th className="c-code" title="the line of your code that made the call; where it isn't known, what sent it">
                    Code
                  </th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {start > 0 && <Spacer height={start * rowHeight} />}
            {drawn.map(({ r, depth, context, inside }, i) => {
              const inbound = isInbound(r);
              const note = inbound ? callsNote(r, tree, grouped && collapsed.has(r.id)) : undefined;
              const { bars, barsOf, barsEnd = 0 } = timeBar ? barsFor(r) : {};
              const waits = r.state === 'pending' || bars?.some((c) => c.state === 'pending');
              return (
                <ListRow
                  key={r.id}
                  r={r}
                  rev={r.rev}
                  index={start + i}
                  depth={depth}
                  requests={requests}
                  selected={r.id === selectedId}
                  kin={!requests && !grouped && r !== openCall && !!r.parentId && r.parentId === openCall?.parentId}
                  held={r.id === menuFor}
                  fresh={fresh?.has(r.id) ?? false}
                  collapsed={inbound && grouped && !requests ? collapsed.has(r.id) : undefined}
                  context={context}
                  inside={inside}
                  note={note?.text}
                  failed={note?.failed ?? 0}
                  alone={note?.alone ?? ''}
                  repeats={tree.repeats.get(r.id)?.length}
                  line={inbound ? undefined : madeAt(r, tree)}
                  parent={parentOf(r)}
                  size={sizeColumn}
                  bars={bars}
                  barsOf={barsOf}
                  barsEnd={barsEnd}
                  now={waits ? now : 0}
                  onSelect={onSelect}
                  onToggleCollapsed={onToggleCollapsed}
                />
              );
            })}
            {end < rows.length && <Spacer height={(rows.length - end) * rowHeight} />}
          </tbody>
        </table>
        {children}
      </section>
      {news.count > 0 && (
        <div className="news">
          <button type="button" onClick={toNewest}>
            <span aria-hidden>↓ </span>
            {news.count} new{news.failed > 0 && `, ${news.failed} failed`}
          </button>
        </div>
      )}
      {foot}
    </div>
  );
}
