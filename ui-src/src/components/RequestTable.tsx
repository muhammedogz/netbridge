import { memo, useLayoutEffect, useRef, useState } from 'react';
import { startedAt } from '../../../src/protocol';
import type { CodeLine, InboundKind } from '../../../src/protocol';
import { hasFailed, statusClassOf } from '../filter';
import { cutNote, fmtBytes, fmtMs, fmtWaited, isGrpcCall, messageOf, pathOf, queryOf, stackText, timingTitle } from '../lib';
import { type InView, ROW_HEIGHT, keptTop } from '../scroll';
import { type Row, type Tree, madeAt } from '../tree';
import type { Connection } from '../useRequests';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { CacheTag } from './CacheTag';
import { CodePlace } from './CodePlace';
import { MockTag } from './MockTag';
import { StatusBadge } from './StatusBadge';

// An id segment (`/users/42`, `/orders/<uuid>`) says little on its own.
const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24,})$/i;

// Name first, like the DevTools Network tab: the last path segment is what
// tells requests apart, so a narrow column truncates the host, not the name.
export function UrlCell({ url, gql, inbound }: { url: string; gql?: string[]; inbound?: boolean }) {
  try {
    const u = new URL(url);
    if (inbound) {
      // The app's own routes: the whole path tells them apart, and `/` is one too.
      return (
        <>
          <span className="name">{pathOf(url)}</span>
          <span className="host">{u.host}</span>
        </>
      );
    }
    if (gql?.length) {
      // GraphQL: every operation shares the url, so its name leads.
      const [type, ...name] = gql[0].split(' ');
      return (
        <>
          <span className={`tag gql ${type}`}>{type === 'subscription' ? 'sub' : type}</span>
          <span className="name">
            {name.join(' ')}
            {gql.length > 1 ? ` +${gql.length - 1}` : ''}
          </span>
          <span className="host">{u.host + u.pathname}</span>
        </>
      );
    }
    const path = u.pathname.length > 1 && u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname;
    let cut = path.lastIndexOf('/') + 1;
    if (cut > 1 && ID_SEGMENT.test(path.slice(cut))) cut = path.lastIndexOf('/', cut - 2) + 1;
    const segment = path.slice(cut);
    return (
      <>
        <span className="name">{(segment || u.host) + queryOf(u)}</span>
        {segment && <span className="host">{u.host + path.slice(0, cut)}</span>}
      </>
    );
  } catch {
    return <>{url}</>;
  }
}

export const KIND_TITLE: Record<InboundKind, string> = {
  page: 'a full page load',
  navigation: 'a client-side navigation: the RSC payload of the next page',
  prefetch: 'a prefetch of a page the user may open next',
  action: 'a server action call',
  api: 'an API route',
};

/** A server action names its function, not the page it was called from. */
function ActionCell({ r }: { r: CapturedRequest }) {
  const action = r.serverAction;
  let where = r.url;
  try {
    const u = new URL(r.url);
    where = u.host + u.pathname;
  } catch {
    /* keep the raw url */
  }
  return (
    <>
      <span className="name" title={action?.file ?? `action ${action?.id}`}>
        {action?.name ?? `${action?.id.slice(0, 10)}…`}
      </span>
      <span className="host">{where}</span>
    </>
  );
}

export const BAR_CLASS: Record<string, string> = { '2xx': 's2', '3xx': 's3', '4xx': 's4', '5xx': 's5', error: 's5' };

/** An inbound request, and when it or its last call ended. */
interface Span {
  parent: CapturedRequest;
  end: number;
}

/**
 * When a call ran within the request that made it, as a bar: calls that
 * waited on each other step down, parallel ones line up, as in the
 * request's waterfall. Rows outside a request have none.
 */
function Timeline({ r, parent, spanEnd, now }: { r: CapturedRequest; parent: CapturedRequest; spanEnd: number; now: number }) {
  const from = startedAt(parent);
  const width = spanEnd - from || 1;
  const start = startedAt(r);
  const end = r.state === 'pending' ? now : start + (r.durationMs ?? 0);
  const left = Math.max(0, Math.min(100, ((start - from) / width) * 100));
  const cls = statusClassOf(r);
  const into = Math.max(0, Math.round(start - from));
  const title =
    r === parent
      ? `${r.method} ${pathOf(r.url)} and its calls: ${fmtMs(width)}`
      : `starts ${fmtMs(into)} into ${parent.method} ${pathOf(parent.url)}`;
  return (
    <span className="tl" title={title}>
      <span
        className={`wf-bar ${BAR_CLASS[cls ?? ''] ?? 'pending'}${r === parent ? ' parent' : ''}`}
        style={{ left: `${left}%`, width: `max(2px, ${Math.min(100 - left, ((end - start) / width) * 100)}%)` }}
      />
    </span>
  );
}

/** Rows rendered beyond the viewport on each side, so fast scrolls don't flash. */
const OVERSCAN = 20;

/** Whether the list is scrolled to its end, give or take two rows. */
const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 60;

/** Stands in for the rows outside the rendered window. */
function Spacer({ height }: { height: number }) {
  return (
    <tr className="spacer" style={{ height }} aria-hidden>
      <td colSpan={8} />
    </tr>
  );
}

/** How long a call has been waiting so far; most are over before it is worth a mention. */
function Waited({ ms }: { ms: number }) {
  return ms < 1000 ? null : <span className="pending">{fmtWaited(ms)}</span>;
}

/** Up to this many calls made outside a request (at startup, say) are followed by a line on where the rest go. */
const FIRST_RUN_ROWS = 50;

/** What the list says before the first request: how to get one, and what to check when none comes. */
function FirstRun({ connection, calls, onHelp }: { connection: Connection; calls: boolean; onHelp: () => void }) {
  // Calls came in, so the setup works; a script or a worker never answers a request at all.
  if (calls)
    return (
      <p id="outside" role="status">
        these ran outside any request: open a page or an API route of your app, and its calls show up under it
      </p>
    );
  if (connection === 'lost')
    return (
      <div id="empty" role="status">
        <p className="empty-lead">not connected to netbridge</p>
        <p>
          start your app through it, e.g. <code>npx netbridge next dev</code>, and this page picks it up
        </p>
      </div>
    );
  return (
    <div id="empty" role="status">
      <p className="empty-lead">
        <span className="pending">●</span> waiting for your server's first request
      </p>
      <ol className="empty-steps">
        <li>open a page of your app, or call one of its API routes</li>
        <li>each request it answers shows up here, with the calls its server made for it underneath</li>
      </ol>
      <p className="empty-head">nothing after a page load?</p>
      <ul className="empty-checks">
        <li>
          the app has to run under netbridge: <code>npx netbridge &lt;your dev command&gt;</code>
        </li>
        <li>only the server's calls show here; the browser's own are in its DevTools</li>
        <li>
          a shell file or Makefile that sets <code>NODE_OPTIONS</code>, <code>PYTHONPATH</code>, <code>RUBYOPT</code> or{' '}
          <code>DOTNET_STARTUP_HOOKS</code> can leave netbridge out; have it add to the value: <code>NODE_OPTIONS="$NODE_OPTIONS --inspect"</code>,{' '}
          <code>PYTHONPATH="src:$PYTHONPATH"</code>, <code>RUBYOPT="-W0 $RUBYOPT"</code>
        </li>
      </ul>
      <button type="button" className="linkbtn" onClick={onHelp}>
        keys and filter syntax (?)
      </button>
    </div>
  );
}

interface RowProps {
  r: CapturedRequest;
  /** Entries change in place: a new number is what draws the row again. */
  rev: number;
  depth: 0 | 1;
  selected: boolean;
  collapsed: boolean;
  /** See Row. */
  context?: boolean;
  inside?: number;
  /** How many calls an inbound request made, how many of them a cache answered, and how many failed. */
  calls?: number;
  cached: number;
  failed: number;
  repeats?: number;
  /** The line of code to show for a call, see madeAt(). */
  line?: CodeLine;
  /** The request whose time the bar is drawn in, and when that ended. */
  parent?: CapturedRequest;
  spanEnd: number;
  /** The current time, for a row that still waits; 0 for the others. */
  now: number;
  onSelect: (id: string) => void;
  onToggleCollapsed: (id: string) => void;
}

/** One row. Moving the selection or a new call leaves the others alone. */
const RequestRow = memo(function RequestRow({
  r,
  depth,
  selected,
  collapsed,
  context,
  inside,
  calls,
  cached,
  failed,
  repeats,
  line,
  parent,
  spanEnd,
  now,
  onSelect,
  onToggleCollapsed,
}: RowProps) {
  const inbound = r.source === 'inbound';
  const cls = [selected ? 'selected' : '', inbound ? 'inbound' : '', depth ? 'child' : '', r.cache ? 'cached' : '', context ? 'context' : '']
    .filter(Boolean)
    .join(' ');
  const via = `${r.source || ''}${r.pid ? ` #${r.pid}` : ''}`;
  return (
    <tr className={cls} onClick={() => onSelect(r.id)}>
      <td className="seq c-seq">{r.seq}</td>
      <td className={`method c-method ${r.method}`}>{r.method}</td>
      <td className="url" title={context ? `${r.url}\nnot a match itself: here for its calls that are` : r.url}>
        {inbound && (
          <button
            type="button"
            className="caret"
            aria-label={collapsed ? 'show calls' : 'hide calls'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapsed(r.id);
            }}
          >
            {collapsed ? '▸' : '▾'}
          </button>
        )}
        {r.kind && (
          <span className={`tag kind ${r.kind}`} title={KIND_TITLE[r.kind]}>
            {r.kind === 'navigation' ? 'nav' : r.kind}
          </span>
        )}
        <MockTag r={r} />
        <CacheTag r={r} />
        {isGrpcCall(r) && <span className="tag gql">gRPC</span>}
        {r.gqlErrors && (
          <span className="tag gqlerr" title={r.gqlErrors.join('\n')}>
            {r.gqlErrors.length} error{r.gqlErrors.length === 1 ? '' : 's'}
          </span>
        )}
        {repeats && (
          <span className="tag dup" title={`the same call ran ${repeats} times for this request`}>
            ×{repeats}
          </span>
        )}
        {calls != null && (
          <span className="tag calls" title="outbound calls made while handling this request">
            {calls} call{calls === 1 ? '' : 's'}
            {cached > 0 && ` · ${cached} cached`}
          </span>
        )}
        {failed > 0 && (
          <span className="tag failed" title="calls that errored, answered 4xx or 5xx, or reported GraphQL errors">
            {failed} failed
          </span>
        )}
        {inside != null && (
          <span className="tag inside" title="calls folded away here that match the filter: ▸ shows them">
            {inside} match{inside === 1 ? '' : 'es'}
          </span>
        )}
        {r.hops && (
          <span className="tag hops" title={r.hops.map((h) => `${h.status ?? '…'} ${h.method} ${h.url}`).join('\n')}>
            redirected
          </span>
        )}
        {r.serverAction ? <ActionCell r={r} /> : <UrlCell url={r.url} gql={r.gql} inbound={inbound} />}
      </td>
      <td>
        <StatusBadge r={r} />
      </td>
      <td className="c-time" title={timingTitle(r)}>
        {r.durationMs != null ? fmtMs(r.durationMs) : r.state === 'pending' ? <Waited ms={now - startedAt(r)} /> : ''}
      </td>
      <td className="c-wf">{parent && <Timeline r={r} parent={parent} spanEnd={spanEnd} now={now} />}</td>
      <td className="c-size" title={r.resBodyTruncated ? `kept: ${cutNote(messageOf(r, 'response'))}` : undefined}>
        {r.size == null ? '' : fmtBytes(r.size)}
      </td>
      <td className="c-from" title={r.stack ? `${stackText(r.stack)}\nvia ${via}` : 'what made it, and the process it ran in'}>
        {line ? <CodePlace line={line} /> : <span className="host">{via}</span>}
      </td>
    </tr>
  );
});

interface Props {
  rows: Row[];
  total: number;
  tree: Tree;
  /** Every entry by id, to find the request a call was made for. */
  byId: ReadonlyMap<string, CapturedRequest>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  collapsed: ReadonlySet<string>;
  onToggleCollapsed: (id: string) => void;
  connection: Connection;
  /** Whether any inbound request was captured: before one, a line under the rows says where its calls will be. */
  answered: boolean;
  onClearFilter: () => void;
  onHelp: () => void;
}

/**
 * The request list. Only the rows in view (plus OVERSCAN) are in the DOM, so
 * a full buffer of thousands of requests scrolls and updates like a short one.
 */
export function RequestTable({
  rows,
  total,
  tree,
  byId,
  selectedId,
  onSelect,
  collapsed,
  onToggleCollapsed,
  connection,
  answered,
  onClearFilter,
  onHelp,
}: Props) {
  const listRef = useRef<HTMLElement>(null);
  const stickRef = useRef(true);
  const [view, setView] = useState({ top: 0, height: 800 });
  const inViewRef = useRef<InView>({ ids: [], offset: 0 });
  /** The selection that was last brought into view. */
  const shownRef = useRef<string | null>(null);
  const foldsRef = useRef(collapsed);
  /** Whether a call is open; one that left the buffer no longer is. */
  const open = selectedId !== null && byId.has(selectedId);

  const look = () => {
    const el = listRef.current;
    if (!el || el.clientHeight === 0) return;
    const top = el.scrollTop;
    const first = Math.floor(top / ROW_HEIGHT);
    const count = Math.ceil(el.clientHeight / ROW_HEIGHT) + 1;
    inViewRef.current = { ids: rows.slice(first, first + count).map((row) => row.r.id), offset: top - first * ROW_HEIGHT };
    setView((v) => (v.top === top && v.height === el.clientHeight ? v : { top, height: el.clientHeight }));
  };

  /** After the rows or the size of the list changed. */
  const place = (reading: string | null) => {
    const el = listRef.current;
    if (!el) return;
    if (el.clientHeight === 0) {
      // On a narrow screen the open call covers the list, which comes back to where it was.
      if (inViewRef.current.ids.length > 0) stickRef.current = false;
      return;
    }
    if (stickRef.current && !open) {
      el.scrollTop = el.scrollHeight;
    } else {
      const top = keptTop(rows.map((row) => row.r.id), inViewRef.current, reading);
      if (top !== undefined) el.scrollTop = top;
    }
    // Rows that came in below an open call may have left the end far away.
    stickRef.current = atEnd(el);
    look();
  };
  const placeRef = useRef(place);
  placeRef.current = place;

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => placeRef.current(null));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Follow new rows while the user is at the bottom and has no call open. If
  // not, what they are looking at stays put when rows above it come (the list
  // is grouped) or go (the buffer is full): the open call if it is in view.
  // Around a fold it is the first row, so the caret stays under the pointer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run whenever the rows change
  useLayoutEffect(() => {
    place(foldsRef.current === collapsed ? selectedId : null);
    foldsRef.current = collapsed;
  }, [rows]);

  // A selection made elsewhere (a link in the detail pane) scrolls into view,
  // once its row is there: the page may have been opened with it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only on a new selection, or until its row shows up
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || el.clientHeight === 0 || shownRef.current === selectedId) return;
    const idx = selectedId ? rows.findIndex((row) => row.r.id === selectedId) : -1;
    if (idx < 0 && selectedId) return;
    shownRef.current = selectedId;
    if (idx < 0) return;
    const y = idx * ROW_HEIGHT;
    // The sticky header covers the first row's worth of the viewport.
    if (y < el.scrollTop + ROW_HEIGHT || y > el.scrollTop + el.clientHeight - 2 * ROW_HEIGHT) {
      stickRef.current = false;
      el.scrollTop = Math.max(0, y - el.clientHeight / 3);
      look();
    }
  }, [selectedId, rows]);

  const start = Math.max(0, Math.floor(view.top / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(rows.length, Math.ceil((view.top + view.height) / ROW_HEIGHT) + OVERSCAN);
  const drawn = rows.slice(start, end);
  const now = useNow(drawn.some(({ r }) => r.state === 'pending'));

  // The span of each request whose rows are drawn, worked out once per render.
  const spans = new Map<string, Span | undefined>();
  const spanOf = (r: CapturedRequest): Span | undefined => {
    const id = r.source === 'inbound' ? r.id : r.parentId;
    if (!id) return undefined;
    if (spans.has(id)) return spans.get(id);
    const calls = tree.children.get(id);
    const parent = r.source === 'inbound' ? r : byId.get(id);
    let span: Span | undefined;
    if (parent && calls?.length) {
      const endOf = (c: CapturedRequest) => (c.state === 'pending' ? now : startedAt(c) + (c.durationMs ?? 0));
      let end = endOf(parent);
      for (const c of calls) end = Math.max(end, endOf(c));
      span = { parent, end };
    }
    spans.set(id, span);
    return span;
  };

  return (
    <section
      id="list"
      ref={listRef}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take focus for the keyboard to scroll it
      tabIndex={0}
      aria-label="requests: ↑ ↓ to move, ? for all keys"
      onScroll={() => {
        const el = listRef.current;
        if (!el || el.clientHeight === 0) return;
        stickRef.current = atEnd(el);
        look();
      }}
    >
      <table>
        <thead>
          <tr>
            <th className="c-seq">#</th>
            <th className="c-method">method</th>
            <th>name</th>
            <th>status</th>
            <th className="c-time">time</th>
            <th className="c-wf">timeline</th>
            <th className="c-size">size</th>
            <th className="c-from" title="the line of your code that made the call; where it isn't known, what sent it">
              from
            </th>
          </tr>
        </thead>
        <tbody>
          {start > 0 && <Spacer height={start * ROW_HEIGHT} />}
          {drawn.map(({ r, depth, context, inside }) => {
            const span = spanOf(r);
            const calls = r.source === 'inbound' ? tree.children.get(r.id) : undefined;
            return (
              <RequestRow
                key={r.id}
                r={r}
                rev={r.rev}
                depth={depth}
                selected={r.id === selectedId}
                collapsed={collapsed.has(r.id)}
                context={context}
                inside={inside}
                calls={calls?.length}
                cached={calls?.filter((c) => c.cache).length ?? 0}
                failed={calls?.filter(hasFailed).length ?? 0}
                repeats={tree.repeats.get(r.id)?.length}
                line={madeAt(r, tree)}
                parent={span?.parent}
                spanEnd={span?.end ?? 0}
                now={r.state === 'pending' ? now : 0}
                onSelect={onSelect}
                onToggleCollapsed={onToggleCollapsed}
              />
            );
          })}
          {end < rows.length && <Spacer height={(rows.length - end) * ROW_HEIGHT} />}
        </tbody>
      </table>
      {(total === 0 || (!answered && rows.length > 0 && total < FIRST_RUN_ROWS)) && (
        <FirstRun connection={connection} calls={total > 0} onHelp={onHelp} />
      )}
      {total > 0 && rows.length === 0 && (
        <div id="empty" role="status">
          <p>no requests match the filter: {total} hidden</p>
          <button type="button" onClick={onClearFilter}>
            show them all
          </button>
        </div>
      )}
    </section>
  );
}
