import { memo } from 'react';
import { startedAt } from '../../../src/protocol';
import type { CodeLine } from '../../../src/protocol';
import { cutNote, fmtBytes, fmtMs, fmtWaited, messageOf, stackText, timingTitle } from '../lib';
import { codeParts, madeFor, nameTitle, rowName, staleToken, statusText, tagsOf } from '../rowText';
import type { CapturedRequest } from '../types';
import { TimeBar } from './TimeBar';

/** What a row for an inbound request says of its calls. */
export interface CallsNote {
  /** `6 calls · 3 in sequence`. */
  text: string;
  /** How many failed, where that is worth saying next to the name. */
  failed: number;
  /** What to say of a request that failed when none of its calls did, or ''. */
  alone: string;
}

export interface RowProps {
  r: CapturedRequest;
  /** Entries change in place: a new number is what draws the row again. */
  rev: number;
  /** Its place in the whole list: only the rows in view are in the page. */
  index: number;
  selected: boolean;
  /** Made for the same request as the open call. */
  kin: boolean;
  /** Its menu is open. */
  held: boolean;
  /** Came in just now, and lights up for a moment. */
  fresh: boolean;
  /** The columns of Requests. */
  requests: boolean;
  depth: 0 | 1;
  /** See Row in tree.ts. */
  context?: boolean;
  inside?: number;
  /** Whether its calls are folded away; undefined where nothing folds. */
  collapsed?: boolean;
  repeats?: number;
  /** The line of code to show for a call, see madeAt(). */
  line?: CodeLine;
  /** The request a call was made for. */
  parent?: CapturedRequest;
  note?: string;
  failed: number;
  alone: string;
  size: boolean;
  /** The calls to draw next to the time, the request whose time they are in, and when that ended. */
  bars?: readonly CapturedRequest[];
  barsOf?: CapturedRequest;
  barsEnd: number;
  /** The current time, for a row that still waits; 0 for the others. */
  now: number;
  onSelect: (id: string) => void;
  onToggleCollapsed: (id: string) => void;
}

function StatusCell({ r }: { r: CapturedRequest }) {
  const { text, tone, title } = statusText(r);
  return (
    <td className={`c-status ${tone}`} title={title}>
      {text}
    </td>
  );
}

/** How long it took, or has been waiting so far; most are over before that is worth a mention. */
function TimeCell({ r, now }: { r: CapturedRequest; now: number }) {
  const waited = r.state === 'pending' ? now - startedAt(r) : 0;
  return (
    <td className="c-time" title={timingTitle(r)}>
      {r.durationMs != null ? fmtMs(r.durationMs) : waited >= 1000 && <span className="pending">{fmtWaited(waited)}</span>}
    </td>
  );
}

function CodeCell({ r, line }: { r: CapturedRequest; line?: CodeLine }) {
  // Its tag says what made it.
  if (r.source === 'replay') return <td className="c-code" />;
  const via = `${r.source || ''}${r.pid ? ` #${r.pid}` : ''}`;
  if (!line)
    return (
      <td className="c-code" title="what made it, and the process it ran in; the line of code isn't known">
        {via}
      </td>
    );
  const { before, name, after } = codeParts(line);
  return (
    <td className="c-code" title={`${stackText(r.stack ?? [line])}\nvia ${via}`}>
      <div className="line">
        {before && <span className="cut-first">{before}</span>}
        <span className="kept">{name}</span>
        {after && <span className="cut-first after">{after}</span>}
      </div>
    </td>
  );
}

function RequestCell({ r, parent, note, depth }: Pick<RowProps, 'r' | 'parent' | 'note' | 'depth'>) {
  // Grouped, the row above has the request.
  if (depth === 1) return <td className="c-request" />;
  if (note !== undefined)
    return (
      <>
        {/* A request has no line of code. In a narrower list only that column is there, and has this. */}
        <td className="c-request" colSpan={2} title={note}>
          {note}
        </td>
        <td className="c-code alone" title={note}>
          {note}
        </td>
      </>
    );
  const { text, title } = madeFor(r, parent);
  return (
    <td className="c-request" title={title}>
      {text}
    </td>
  );
}

function NameCell({ r, context, inside, collapsed, repeats, failed, alone, onToggleCollapsed }: RowProps) {
  const [name, host] = rowName(r);
  const { note, tone } = statusText(r);
  return (
    <td className="c-name" title={nameTitle(r, repeats, context)}>
      <div className="nm">
        {collapsed !== undefined && (
          <button
            type="button"
            className="caret"
            aria-label={collapsed ? 'show calls' : 'hide calls'}
            aria-expanded={!collapsed}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapsed(r.id);
            }}
          >
            {collapsed ? '▸' : '▾'}
          </button>
        )}
        <span className="what">
          <span className="name">{name}</span>
          {host && <span className="host">{host}</span>}
        </span>
        {failed > 0 && (
          <span className="note err failures" title="calls that errored, answered 4xx or 5xx, or reported GraphQL errors">
            {failed}
            <span className="word"> failed</span>
            <span className="unit"> {failed === 1 ? 'call' : 'calls'}</span>
          </span>
        )}
        <span className="tags">
          {note && <span className={`note ${tone}`}>{note}</span>}
          {alone && (
            <span className="note err said" title={alone}>
              its calls were fine
            </span>
          )}
          {inside != null && (
            <span className="note inside" title="calls folded away here that match the filter: ▸ shows them">
              {inside} match{inside === 1 ? '' : 'es'}
            </span>
          )}
          {tagsOf(r, staleToken(r)).map((t) => (
            <span key={t.text} className={`${t.look === 'err' ? 'note err' : `tag ${t.look ?? ''}`}${t.said ? ' said' : ''}`} title={t.title}>
              {t.text}
            </span>
          ))}
        </span>
      </div>
    </td>
  );
}

/** One row. Moving the selection or a new call leaves the others alone. */
export const ListRow = memo(function ListRow(props: RowProps) {
  const { r, index, selected, kin, held, fresh, requests, depth, context, note, line, parent, size, bars, barsOf, barsEnd, now, onSelect } = props;
  const inbound = r.source === 'inbound';
  const cls = [
    selected && 'selected',
    kin && 'kin',
    held && 'held',
    fresh && 'fresh',
    inbound && 'inbound',
    depth === 1 && 'child',
    r.cache && 'cached',
    context && 'context',
  ].filter(Boolean);
  return (
    <tr
      className={cls.join(' ')}
      data-id={r.id}
      aria-rowindex={index + 2}
      aria-current={selected || undefined}
      title={kin ? 'same request as the open call' : undefined}
      onClick={() => onSelect(r.id)}
    >
      <StatusCell r={r} />
      <td className={`c-method method ${r.method}`}>{r.method}</td>
      <TimeCell r={r} now={now} />
      {bars && <td className="c-bar">{barsOf && <TimeBar bars={bars} parent={barsOf} end={barsEnd} now={now} />}</td>}
      <NameCell {...props} />
      {requests ? (
        <td className="c-calls" title={note}>
          {note}
        </td>
      ) : (
        <>
          {size && (
            <td className="c-size" title={r.resBodyTruncated ? `kept: ${cutNote(messageOf(r, 'response'))}` : undefined}>
              {r.size == null ? '' : fmtBytes(r.size)}
            </td>
          )}
          <RequestCell r={r} parent={parent} note={note} depth={depth} />
          {!inbound && <CodeCell r={r} line={line} />}
        </>
      )}
    </tr>
  );
});
