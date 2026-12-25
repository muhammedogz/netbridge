import { X } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { activePicks, type Picks } from '../filter';
import { useSettings } from '../settings';
import type { CapturedRequest } from '../types';
import { usePopup } from '../usePopup';
import { FiltersPanel } from './FiltersPanel';
import { type MenuActions, MoreMenu } from './MoreMenu';
import { pauseLabel } from './Paused';

const FILTER_HELP = [
  'space-separated terms, all must match (case-insensitive)',
  'text: url, method, status, error, headers, bodies',
  '-term: hide what the term matches',
  'url: host: path: method: status: source: from: op: kind: match one attribute',
  'host:=localhost:80: with "=", the whole attribute and not a part of it; a path with any query',
  'from: the code that made the call: a file, a line such as lib/user.ts:12, or a function',
  'op: a GraphQL operation; kind: page, navigation, prefetch, action or api',
  'keys: / focuses this box; ↑ ↓ (or k j) walk the list; Esc closes what is open; ? shows them all',
  'e.g. -host:localhost:4318 method:post status:5xx',
].join('\n');

interface Props {
  /** The switch between the views of the list, next to the name. */
  tabs?: ReactNode;
  requests: readonly CapturedRequest[];
  text: string;
  onText: (text: string) => void;
  picks: Picks;
  onPicks: (picks: Picks) => void;
  /** Whether the list has requests in it: always in Incoming, and in Outgoing when it is grouped. */
  withRequests: boolean;
  /** Whether one of those counts as failed with a failed call. */
  withCalls: boolean;
  /** What an export of what is shown has, see exportLabel(). Asked for when the menu opens. */
  shownExport: () => string | null;
  /** How many of them failed, of those that the other filters let through. */
  failed: number;
  failedOnly: boolean;
  onFailedOnly: (on: boolean) => void;
  shown: number;
  total: number;
  mocksOn: number;
  /** How many entries a paused list doesn't show yet; null while it isn't paused. */
  waiting: number | null;
  /** False once nothing can come in any more. */
  canPause: boolean;
  version?: string;
  /** Started with --shared: this page can only look. */
  shared?: boolean;
  actions: MenuActions;
}

export function TopBar({
  tabs,
  requests,
  text,
  onText,
  picks,
  onPicks,
  failed,
  failedOnly,
  onFailedOnly,
  shown,
  total,
  withRequests,
  withCalls,
  shownExport,
  mocksOn,
  waiting,
  canPause,
  version,
  shared,
  actions,
}: Props) {
  const { mocksButton } = useSettings();
  const filters = usePopup();
  const more = usePopup();
  const filterRef = useRef<HTMLInputElement>(null);
  const active = activePicks(picks);

  return (
    <header>
      <h1 title="the network tab your server never had">netbridge</h1>
      {shared && (
        <span className="shared" title="started with --shared: nothing can be sent or mocked from here, and secrets are hidden">
          read-only
        </span>
      )}
      {tabs}
      <div className="filter-box">
        <input
          id="filter"
          ref={filterRef}
          type="text"
          placeholder="Filter: text, status:5xx, -host:…"
          aria-label="filter requests"
          aria-describedby="count"
          autoComplete="off"
          spellCheck={false}
          title={FILTER_HELP}
          value={text}
          onChange={(e) => onText(e.target.value)}
        />
        {text && (
          <button
            type="button"
            title="empty the filter box"
            aria-label="empty the filter box"
            onClick={() => {
              // This button goes away, and would take the focus with it.
              filterRef.current?.focus();
              onText('');
            }}
          >
            <X aria-hidden />
          </button>
        )}
      </div>
      <span id="count" title={shown < total ? `${total - shown} hidden by the filter` : undefined}>
        {shown < total && `${shown} of ${total}`}
      </span>
      {(failed > 0 || failedOnly) && (
        <button
          type="button"
          className="failed"
          aria-pressed={failedOnly}
          title={`only what failed: 4xx, 5xx, no answer, or GraphQL errors${withCalls ? ', in the request or in a call it made' : ''}`}
          onClick={() => onFailedOnly(!failedOnly)}
        >
          {failed} failed
        </button>
      )}
      <div className="filters" ref={filters.rootRef}>
        <button
          type="button"
          ref={filters.buttonRef}
          className="filters-button"
          aria-expanded={filters.open}
          onClick={() => filters.setOpen(!filters.open)}
        >
          Filters{active.length > 0 && ` (${active.length})`} ▾
        </button>
        {filters.open && <FiltersPanel requests={requests} withRequests={withRequests} picks={picks} onPicks={onPicks} />}
      </div>
      {active.length > 0 && (
        <fieldset className="picks" aria-label="active filters">
          {active.map(({ label, without }) => (
            <button
              type="button"
              key={label}
              title="remove this filter"
              aria-label={`remove filter ${label}`}
              onClick={() => {
                // This button goes away, and would take the focus with it.
                filters.buttonRef.current?.focus();
                onPicks(without);
              }}
            >
              {label} ✕
            </button>
          ))}
        </fieldset>
      )}
      <div className="actions">
        {!shared && (mocksOn > 0 || mocksButton === 'always') && (
          <button
            type="button"
            className={mocksOn ? 'mocks-on' : ''}
            title="mock rules: answer, delay or fail the app's outbound calls"
            onClick={actions.onMocks}
          >
            {mocksOn ? `${mocksOn} mock${mocksOn === 1 ? '' : 's'} on` : 'Mocks'}
          </button>
        )}
        <button
          type="button"
          className={`not-narrow${waiting === null ? '' : ' paused'}`}
          title={
            waiting !== null
              ? 'show what came in, and go on (p)'
              : canPause
                ? 'no new rows until you resume; netbridge goes on capturing (p)'
                : "netbridge isn't running any more"
          }
          aria-disabled={!canPause}
          onClick={() => canPause && actions.onPause()}
        >
          {pauseLabel(waiting)}
        </button>
        <button type="button" className="not-narrow" title={shared ? 'clear the list in this tab, for nobody else' : 'clear the list'} onClick={actions.onClear}>
          Clear
        </button>
        <div className="copymenu" ref={more.rootRef}>
          <button
            type="button"
            ref={more.buttonRef}
            className="more"
            title="more"
            aria-label="more"
            aria-haspopup="menu"
            aria-expanded={more.open}
            onClick={() => more.setOpen(!more.open)}
          >
            ⋯
          </button>
          {more.open && (
            <MoreMenu
              actions={actions}
              mocksOn={mocksOn}
              waiting={waiting}
              canPause={canPause}
              shown={shownExport()}
              version={version}
              shared={shared}
              onFilters={() => filters.setOpen(true)}
              onClose={() => {
                more.setOpen(false);
                // A dialog that opens now gives the focus back to where it is.
                more.buttonRef.current?.focus();
              }}
            />
          )}
        </div>
      </div>
    </header>
  );
}
