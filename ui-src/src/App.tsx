import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useRequests } from './useRequests';
import { useFilterText } from './useFilterText';
import { RequestTable } from './components/RequestTable';
import { DetailPane } from './components/DetailPane';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AgentDialog } from './components/AgentDialog';
import { HelpDialog } from './components/HelpDialog';
import { HostsDialog } from './components/HostsDialog';
import { MocksDialog } from './components/Mocks';
import { SettingsDialog } from './components/SettingsDialog';
import { TopBar } from './components/TopBar';
import { hostOf, statusName } from '../../src/protocol';
import { buildTree, toRows } from './tree';
import { type ExportKind, downloadBlob, downloadEntry, exportFile, pathOf } from './lib';
import {
  activePicks,
  durationBounds,
  isFailed,
  matchesFilter,
  matchesStructured,
  NO_PICKS,
  type Picks,
  parseFilter,
  toggled,
  wantsInbound,
} from './filter';
import { useSettings } from './settings';
import type { ViewConfig } from './types';

function idFromHash(): string | null {
  try {
    return decodeURIComponent(location.hash.slice(1)) || null;
  } catch {
    return null; // a malformed escape such as `#%`
  }
}

export function App({ config }: { config: ViewConfig }) {
  const { requests, connection, clearAll, mocks } = useRequests(config.bufferLimit);
  const { grouped } = useSettings();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [showMocks, setShowMocks] = useState(false);
  const [showAgent, setShowAgent] = useState(false);
  const [showHosts, setShowHosts] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [filterText, setFilterText] = useFilterText(config);
  const [picks, setPicks] = useState<Picks>(NO_PICKS);
  const [failedOnly, setFailedOnly] = useState(false);
  // `#<id>` selects an entry: the overlay's "open in netbridge" links here.
  const [selectedId, setSelectedId] = useState<string | null>(() => idFromHash());
  // Defer the expensive scan (bodies can total hundreds of MB) so keystrokes
  // render immediately and the row list catches up a frame later.
  const deferredFilter = useDeferredValue(filterText);
  const terms = useMemo(() => parseFilter(deferredFilter, config.cwd), [deferredFilter, config]);

  // The flat list has outbound calls only, unless the filter asks for inbound requests.
  const showInbound = grouped || picks.sources.has('inbound') || wantsInbound(terms);
  const listed = useMemo(
    () => (showInbound ? requests : requests.filter((r) => r.source !== 'inbound')),
    [requests, showInbound]
  );
  const matching = useMemo(() => {
    const structured = { ...picks, ...durationBounds(picks) };
    const base = activePicks(picks).length > 0 ? listed.filter((r) => matchesStructured(r, structured)) : listed;
    if (terms.length === 0) return base;
    return base.filter((r) => matchesFilter(r, terms));
  }, [listed, terms, picks]);
  const failed = useMemo(() => matching.filter(isFailed), [matching]);
  const filtered = failedOnly ? failed : matching;
  const tree = useMemo(() => buildTree(requests), [requests]);
  const rows = useMemo(() => toRows(listed, filtered, tree, grouped, collapsed), [listed, filtered, tree, grouped, collapsed]);
  const enabledMocks = mocks.filter((m) => m.enabled).length;
  // Stops at the first inbound request, so a long scan happens only in a short list.
  // The line under the rows is about grouping, so the flat list goes without.
  const answered = useMemo(
    () => !grouped || requests.length >= 50 || requests.some((r) => r.source === 'inbound'),
    [requests, grouped]
  );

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

  // From what is on screen, so it works after netbridge has stopped, too.
  const onExport = (kind: ExportKind, shownOnly: boolean) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const entries = shownOnly ? filtered : requests;
    downloadBlob(exportFile(kind, entries, config.version ?? '0.0.0'), `netbridge-export-${stamp}.${kind}`);
  };

  return (
    <>
      {/* `tabs` is the place for the switch between Calls and Requests. */}
      <TopBar
        requests={requests}
        text={filterText}
        onText={setFilterText}
        picks={picks}
        onPicks={setPicks}
        failed={failed.length}
        failedOnly={failedOnly}
        onFailedOnly={setFailedOnly}
        shown={filtered.length}
        total={listed.length}
        mocksOn={enabledMocks}
        version={config.version}
        actions={{
          onHosts: () => setShowHosts(true),
          onMocks: () => setShowMocks(true),
          onAgent: () => setShowAgent(true),
          onSettings: () => setShowSettings(true),
          onHelp: () => setShowHelp(true),
          onExport,
          onClear: async () => {
            await clearAll();
            setSelectedId(null);
          },
        }}
      />
      {connection === 'lost' && (
        <div id="lost" role="status">
          netbridge isn't running any more: this is what it had captured, and export still saves it. Once it runs again, the list starts over.
        </div>
      )}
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
            setPicks(NO_PICKS);
            setFailedOnly(false);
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
            inside={false}
            onOpenRequest={setSelectedId}
            onOpenCall={setSelectedId}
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
      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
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
