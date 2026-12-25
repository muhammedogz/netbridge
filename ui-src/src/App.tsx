import { Bot, CircleHelp, FlaskConical, Server, Trash2 } from 'lucide-react';
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useRequests } from './useRequests';
import { useFilterText } from './useFilterText';
import { RequestTable } from './components/RequestTable';
import { ThemeToggle } from './components/ThemeToggle';
import { DetailPane } from './components/DetailPane';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ExportMenu } from './components/ExportMenu';
import { FilterBar } from './components/FilterBar';
import { AgentDialog } from './components/AgentDialog';
import { HelpDialog } from './components/HelpDialog';
import { HostsDialog } from './components/HostsDialog';
import { MocksDialog } from './components/Mocks';
import { SettingsMenu } from './components/SettingsMenu';
import { UnseenClients } from './components/UnseenClients';
import { hostOf, statusName } from '../../src/protocol';
import { buildTree, toRows } from './tree';
import { type ExportKind, downloadBlob, downloadEntry, exportFile, pathOf } from './lib';
import {
  matchesFilter,
  matchesStructured,
  parseDurationMs,
  parseFilter,
  type StatusClass,
} from './filter';
import type { CapturedRequest, ViewConfig } from './types';

const FILTER_HELP = [
  'space-separated terms, all must match (case-insensitive)',
  'text: url, method, status, error, headers, bodies',
  '-term: hide what the term matches',
  'url: host: path: method: status: source: from: op: kind: match one attribute',
  'host:=localhost:80: with "=", the whole attribute and not a part of it',
  'from: the code that made the call: a file, a line such as lib/user.ts:12, or a function',
  'op: a GraphQL operation; kind: page, navigation, prefetch, action or api',
  'keys: / focuses this box; ↑ ↓ (or k j) walk the list; Esc closes the detail pane; ? shows them all',
  'e.g. -host:localhost:4318 method:post status:5xx',
].join('\n');

/** '0' picks the flat list in settings; grouped is the default. */
const GROUP_KEY = 'netbridge-group';

function idFromHash(): string | null {
  try {
    return decodeURIComponent(location.hash.slice(1)) || null;
  } catch {
    return null; // a malformed escape such as `#%`
  }
}

function storedGroup(): boolean {
  try {
    return localStorage.getItem(GROUP_KEY) !== '0';
  } catch {
    return true;
  }
}

function toggled<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export function App({ config }: { config: ViewConfig }) {
  const { requests, connection, clearAll, mocks, unseen } = useRequests(config.bufferLimit);
  const [grouped, setGrouped] = useState(storedGroup);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [showMocks, setShowMocks] = useState(false);
  const [showAgent, setShowAgent] = useState(false);
  const [showHosts, setShowHosts] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [filterText, setFilterText] = useFilterText(config);
  const [methods, setMethods] = useState<ReadonlySet<string>>(new Set());
  const [statuses, setStatuses] = useState<ReadonlySet<StatusClass>>(new Set());
  const [sources, setSources] = useState<ReadonlySet<string>>(new Set());
  const [durMin, setDurMin] = useState('');
  const [durMax, setDurMax] = useState('');
  // `#<id>` selects an entry: the overlay's "open in netbridge" links here.
  const [selectedId, setSelectedId] = useState<string | null>(() => idFromHash());
  // Defer the expensive scan (bodies can total hundreds of MB) so keystrokes
  // render immediately and the row list catches up a frame later.
  const deferredFilter = useDeferredValue(filterText);
  const terms = useMemo(() => parseFilter(deferredFilter, config.cwd), [deferredFilter, config]);

  // An inverted range (min > max) is flagged in the bar and ignored here.
  let minMs = parseDurationMs(durMin);
  let maxMs = parseDurationMs(durMax);
  if (minMs != null && maxMs != null && minMs > maxMs) minMs = maxMs = null;

  const anyStructured = methods.size + statuses.size + sources.size > 0 || minMs != null || maxMs != null;

  // The flat list is the classic view: outbound calls only, unless the
  // inbound source is picked in the filter bar.
  const showInbound = grouped || sources.has('inbound');
  const listed = useMemo(
    () => (showInbound ? requests : requests.filter((r) => r.source !== 'inbound')),
    [requests, showInbound]
  );
  const filtered = useMemo(() => {
    const structured = { methods, statuses, sources, minMs, maxMs };
    const base = anyStructured ? listed.filter((r) => matchesStructured(r, structured)) : listed;
    if (terms.length === 0) return base;
    return base.filter((r) => matchesFilter(r, terms));
  }, [listed, terms, methods, statuses, sources, minMs, maxMs, anyStructured]);
  const hidden = listed.length - filtered.length;
  const tree = useMemo(() => buildTree(requests), [requests]);
  const rows = useMemo(() => toRows(filtered, tree, grouped, collapsed), [filtered, tree, grouped, collapsed]);
  const enabledMocks = mocks.filter((m) => m.enabled).length;
  // Stops at the first inbound request, so a long scan happens only in a short list.
  const answered = useMemo(() => requests.length >= 50 || requests.some((r) => r.source === 'inbound'), [requests]);

  useEffect(() => {
    const onHash = () => setSelectedId(idFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // In step with what is selected, or the same link followed twice would do
  // nothing the second time.
  useEffect(() => {
    if (idFromHash() === selectedId) return;
    history.replaceState(null, '', selectedId ? `#${encodeURIComponent(selectedId)}` : location.pathname + location.search);
  }, [selectedId]);

  // Escape: leave the filter box first, then close the detail pane. Open
  // dropdown menus own the key themselves and must not also close the pane.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.copymenu-pop, .resend-overlay')) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.tagName === 'INPUT') {
        active.blur();
        return;
      }
      setSelectedId(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Keyboard: ↑/↓ (or k/j) walk the list, / jumps to the filter, ? shows them all. Typing in
  // a field and open dialogs keep their keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('.resend-overlay, .copymenu-pop')) return;
      if (e.key === '/') {
        e.preventDefault();
        document.getElementById('filter')?.focus();
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        setShowHelp(true);
        return;
      }
      const step = e.key === 'ArrowDown' || e.key === 'j' ? 1 : e.key === 'ArrowUp' || e.key === 'k' ? -1 : 0;
      if (!step || rows.length === 0) return;
      e.preventDefault();
      setSelectedId((cur) => {
        const at = cur ? rows.findIndex((row) => row.r.id === cur) : -1;
        const next = at < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + step));
        return rows[next].r.id;
      });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [rows]);

  const byId = useMemo(() => new Map(requests.map((r) => [r.id, r])), [requests]);
  const selected = selectedId ? (byId.get(selectedId) ?? null) : null;
  const parent = selected?.parentId ? (byId.get(selected.parentId) ?? null) : null;
  const original = selected?.replayOf ? (byId.get(selected.replayOf) ?? null) : null;

  // The same functions on every render, so a row whose entry did not change is not drawn again.
  const onRow = useCallback((id: string) => setSelectedId((cur) => (cur === id ? null : id)), []);
  const onFold = useCallback((id: string) => setCollapsed((s) => toggled(s, id)), []);

  const clearChips = () => {
    setMethods(new Set());
    setStatuses(new Set());
    setSources(new Set());
    setDurMin('');
    setDurMax('');
  };

  // From what is on screen, so it works after netbridge has stopped, too.
  const onExport = (kind: ExportKind, entries: readonly CapturedRequest[]) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    downloadBlob(exportFile(kind, entries, config.version ?? '0.0.0'), `netbridge-export-${stamp}.${kind}`);
  };

  return (
    <>
      <header>
        <div
          id="live"
          className={connection === 'live' ? 'on' : ''}
          role="img"
          aria-label={connection === 'live' ? 'live' : 'not connected'}
          title={connection === 'live' ? 'live: new requests appear as they happen' : 'not connected to netbridge'}
        />
        <h1 title="the network tab your server never had">
          netbridge{' '}
          {config.version && (
            <span className="version" title="netbridge version">
              v{config.version}
            </span>
          )}
        </h1>
        <div className="filterbox">
          <input
            id="filter"
            type="text"
            placeholder="filter: text, status:5xx, -host:…"
            aria-label="filter requests"
            aria-describedby="count"
            title={FILTER_HELP}
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
          <button
            type="button"
            className="help"
            title="keys and filter syntax (?)"
            aria-label="keys and filter syntax"
            onClick={() => setShowHelp(true)}
          >
            <CircleHelp aria-hidden />
          </button>
          <span id="count" title={hidden > 0 ? `${hidden} hidden by the filter` : 'requests in the list'}>
            {filterText || anyStructured ? `${filtered.length}/${listed.length}` : listed.length}
          </span>
        </div>
        <div className="actions">
          <button type="button" title="calls, failures and timing per backend" onClick={() => setShowHosts(true)}>
            <Server aria-hidden />
            <span className="lbl">hosts</span>
          </button>
          <button
            type="button"
            className={enabledMocks ? 'on' : ''}
            title="mock rules: answer, delay or fail the app's outbound calls"
            onClick={() => setShowMocks(true)}
          >
            <FlaskConical aria-hidden />
            <span className="lbl-narrow">mocks</span>
            {enabledMocks > 0 && <span title="rules on">{enabledMocks}</span>}
          </button>
          <button
            type="button"
            className="agent"
            title="connect an AI agent: the MCP server or the HTTP API"
            onClick={() => setShowAgent(true)}
          >
            <Bot aria-hidden />
            <span className="lbl">AI agent</span>
          </button>
          <ExportMenu onExport={onExport} all={requests} shown={hidden > 0 ? filtered : null} />
          <button
            type="button"
            title="clear the list"
            aria-label="clear the list"
            onClick={async () => {
              await clearAll();
              setSelectedId(null);
            }}
          >
            <Trash2 aria-hidden />
            <span className="lbl">clear</span>
          </button>
          <ThemeToggle />
          <SettingsMenu
            onAgent={() => setShowAgent(true)}
            onHelp={() => setShowHelp(true)}
            grouped={grouped}
            onGrouped={(g) => {
              setGrouped(g);
              try {
                localStorage.setItem(GROUP_KEY, g ? '1' : '0');
              } catch {
                /* ignore */
              }
            }}
          />
        </div>
      </header>
      {connection === 'lost' && (
        <div id="lost" role="status">
          netbridge isn't running any more: this is what it had captured, and export still saves it. Once it runs again, the list starts over.
        </div>
      )}
      <UnseenClients clients={unseen} />
      <FilterBar
        requests={requests}
        methods={methods}
        statuses={statuses}
        sources={sources}
        durMin={durMin}
        durMax={durMax}
        onToggleMethod={(m) => setMethods((s) => toggled(s, m))}
        onToggleStatus={(st) => setStatuses((s) => toggled(s, st))}
        onToggleSource={(src) => setSources((s) => toggled(s, src))}
        onDurMin={setDurMin}
        onDurMax={setDurMax}
        onClear={clearChips}
      />
      <main className={selected ? 'has-detail' : ''}>
        <RequestTable
          rows={rows}
          total={listed.length}
          tree={tree}
          byId={byId}
          selectedId={selectedId}
          onSelect={onRow}
          collapsed={collapsed}
          onToggleCollapsed={onFold}
          connection={connection}
          answered={answered}
          onHelp={() => setShowHelp(true)}
          onClearFilter={() => {
            setFilterText('');
            clearChips();
          }}
        />
        <ErrorBoundary
          resetKey={selected ? `${selected.id} ${selected.state}` : ''}
          fallback={(error) => (
            <div id="detail" className="open">
              <div className="inner">
                <button type="button" className="close" aria-label="close" onClick={() => setSelectedId(null)}>
                  ✕
                </button>
                <h2>{selected?.url}</h2>
                <div className="error">this request can't be shown: {error.message}</div>
                {selected && (
                  <button type="button" className="iconbtn" onClick={() => downloadEntry(selected)}>
                    download entry
                  </button>
                )}
              </div>
            </div>
          )}
        >
          <DetailPane
            r={selected}
            parent={parent}
            original={original}
            tree={tree}
            onClose={() => setSelectedId(null)}
            onSelectEntry={setSelectedId}
          />
        </ErrorBoundary>
      </main>
      {/* What ↑ ↓ moved to, read out: the open call is elsewhere on the page. */}
      <div className="sr-only" aria-live="polite">
        {selected ? `${selected.method} ${pathOf(selected.url)} ${statusName(selected) || selected.state}` : ''}
      </div>
      {showMocks && <MocksDialog rules={mocks} onClose={() => setShowMocks(false)} />}
      {showAgent && <AgentDialog onClose={() => setShowAgent(false)} />}
      {showHelp && <HelpDialog onClose={() => setShowHelp(false)} />}
      {showHosts && (
        <HostsDialog
          requests={requests}
          onClose={() => setShowHosts(false)}
          onPick={(host) => {
            setShowHosts(false);
            // Swap any host: term for this one; keep the rest of the filter,
            // but for what would hide every call to it, such as an --hide.
            const calls = requests.filter((r) => r.source !== 'inbound' && hostOf(r.url) === host);
            const rest = filterText
              .split(/\s+/)
              .filter((t) => t && !/^-?(host|domain):/i.test(t) && calls.some((r) => matchesFilter(r, parseFilter(t))));
            setFilterText([...rest, `host:=${host}`].join(' '));
          }}
        />
      )}
    </>
  );
}
