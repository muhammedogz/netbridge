import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useRequests } from './useRequests';
import { useFilterText } from './useFilterText';
import { FIRST_RUN_ROWS, FirstRun, NothingMatches, OutsideNote } from './components/FirstRun';
import { type Place, RequestTable, newPlace } from './components/RequestTable';
import { useRowMenu } from './components/RowMenu';
import { DetailPane } from './components/DetailPane';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AgentDialog } from './components/AgentDialog';
import { HelpDialog } from './components/HelpDialog';
import { HostsDialog } from './components/HostsDialog';
import { MocksDialog } from './components/Mocks';
import { SettingsDialog } from './components/SettingsDialog';
import { Tabs } from './components/Tabs';
import { TopBar } from './components/TopBar';
import { UnseenClients } from './components/UnseenClients';
import { hostOf, statusName } from '../../src/protocol';
import { failedAlone } from './findings';
import { exported, failedIn, isInbound, listedIn, matchingIn, ranked, slowestFirst } from './list';
import { type Nav, START, type Tab, arrived, back, click, openCall, openId, settled, switchTo, toNextFailed, toReplay, walk, walked } from './nav';
import { buildTree, toRows } from './tree';
import { type ExportKind, downloadBlob, downloadEntry, exportFile, pathOf } from './lib';
import {
  NO_PICKS,
  type Picks,
  activePicks,
  isFailed,
  onlyHost,
  parseFilter,
  toggled,
  withTerm,
  withoutTerm,
} from './filter';
import { useSettings } from './settings';
import type { ViewConfig } from './types';

const focusList = () => document.getElementById('list')?.focus({ preventScroll: true });

function idFromHash(): string | null {
  try {
    return decodeURIComponent(location.hash.slice(1)) || null;
  } catch {
    return null; // a malformed escape such as `#%`
  }
}

export function App({ config }: { config: ViewConfig }) {
  const { requests, run, connection, clearAll, mocks, unseen } = useRequests(config.bufferLimit);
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
  // Only for the run it was asked for: the ranks of rows that are gone say nothing about new ones.
  const [sortedRun, setSortedRun] = useState<number | null>(null);
  const sorted = sortedRun === run;
  // Defer the expensive scan (bodies can total hundreds of MB) so keystrokes
  // render immediately and the row list catches up a frame later.
  const deferredFilter = useDeferredValue(filterText);
  const terms = useMemo(() => parseFilter(deferredFilter, config.cwd), [deferredFilter, config]);

  const byId = useMemo(() => new Map(requests.map((r) => [r.id, r])), [requests]);
  const tree = useMemo(() => buildTree(requests), [requests]);
  // A script or a worker answers no request: it has calls only, and no tabs.
  const hasRequests = useMemo(() => requests.some(isInbound), [requests]);

  // `#<id>` opens an entry: the overlay's "open in netbridge" links here.
  const [navigation, setNavigation] = useState<Nav>(() => ({ ...START, wanted: idFromHash() }));
  const there = arrived(navigation, byId, grouped);
  if (there !== navigation) setNavigation(there);
  const nav = useMemo(() => settled(navigation, byId, grouped, hasRequests), [navigation, byId, grouped, hasRequests]);
  const settleRef = useRef((n: Nav) => n);
  settleRef.current = (n) => settled(n, byId, grouped, hasRequests);
  const go = useCallback((step: (nav: Nav) => Nav) => setNavigation((n) => step(settleRef.current(n))), []);
  /** Also for one that is still on its way, such as a replay. */
  const openEntry = useCallback((id: string) => go((n) => ({ ...n, wanted: id })), [go]);
  const navRef = useRef(nav);
  navRef.current = nav;
  /** For a resend, called as it starts: what it returns leads to the replay. */
  const onSend = useCallback(() => {
    const from = navRef.current;
    return (id: string) => go((n) => toReplay(n, from, id));
  }, [go]);
  const close = useCallback(() => go(back), [go]);
  const { tab } = nav;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the lists of another run start over
  const places = useMemo<Record<Tab, Place>>(() => ({ calls: newPlace(), requests: newPlace() }), [run]);

  // Both tabs: Calls says how many requests failed that it has nothing on.
  const listed = useMemo(() => listedIn(tab, requests, grouped), [tab, requests, grouped]);
  const matching = useMemo(() => matchingIn(tab, listed, tree, terms, picks), [tab, listed, tree, terms, picks]);
  const otherTab: Tab = tab === 'calls' ? 'requests' : 'calls';
  const inOther = useMemo(
    () => matchingIn(otherTab, listedIn(otherTab, requests, false), tree, terms, picks),
    [otherTab, requests, tree, terms, picks]
  );
  const alone = useMemo(() => (tab === 'calls' ? inOther.filter((r) => failedAlone(r, tree)).length : 0), [tab, inOther, tree]);
  const isBad = useMemo(() => failedIn(tab, tree), [tab, tree]);
  const failed = useMemo(() => matching.filter(isBad), [matching, isBad]);
  const filtered = failedOnly ? failed : matching;

  /** Changes with whatever chooses the rows or their order. */
  const view = [tab, grouped, sorted, failedOnly, deferredFilter, ...activePicks(picks).map((p) => p.label)].join(' ');
  // Kept as it was when the list was sorted: a call that finishes would move rows under the pointer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when another view is asked for
  const ranks = useMemo(() => (sorted ? slowestFirst(filtered, Date.now()) : null), [view]);
  const rows = useMemo(() => {
    const inOrder = toRows(listed, filtered, tree, grouped && tab === 'calls', collapsed);
    return ranks ? ranked(inOrder, ranks, tree) : inOrder;
  }, [listed, filtered, tree, grouped, tab, collapsed, ranks]);
  const enabledMocks = mocks.filter((m) => m.enabled).length;

  useEffect(() => {
    const onHash = () => {
      const id = idFromHash();
      if (id) openEntry(id);
      else go((n) => back({ ...n, inner: null }));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [go, openEntry]);

  // In step with what is open, or the same link followed twice would do
  // nothing the second time.
  const shownId = nav.wanted ?? openId(nav);
  useEffect(() => {
    if (idFromHash() === shownId) return;
    history.replaceState(null, '', shownId ? `#${encodeURIComponent(shownId)}` : location.pathname + location.search);
  }, [shownId]);

  const { menuFor, openMenu, menu } = useRowMenu({
    byId,
    tree,
    mocks,
    grouped: grouped && tab === 'calls',
    bothTabs: hasRequests,
    stopped: connection === 'lost',
    onHide: (r, term) => {
      setFilterText(withTerm(filterText, term));
      if (nav.selected[tab] === r.id) go((n) => back({ ...n, inner: null }));
    },
    onOnlyHost: (r) => setFilterText(onlyHost(filterText, hostOf(r.url), requests)),
    onUnhide: (term) => setFilterText(withoutTerm(filterText, term)),
    onSend,
  });

  // Escape: leave the filter box first, then go back to the request or the
  // list. Open menus own the key themselves and must not also close the pane.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.copymenu-pop, .resend-overlay')) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.tagName === 'INPUT') {
        active.blur();
        return;
      }
      // What closes would take the focus with it.
      if (active?.closest('#detail') && openId(back(navRef.current)) === null) focusList();
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);

  // Keyboard: ↑/↓ (or k/j) walk the list or the calls of the open request, n goes to the next
  // failure, Enter into the pane, m opens a menu, / jumps to the filter, ? shows them all. Typing in a field and
  // open dialogs keep their keys.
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
      if (e.key === 'Enter') {
        // A button of the list has its own use for it.
        if (t?.closest('button, a, [role="separator"], #detail')) return;
        const pane = document.getElementById('detail');
        if (!pane) return;
        e.preventDefault();
        pane.focus({ preventScroll: true });
        return;
      }
      if (e.key === 'm') {
        const row = document.querySelector<HTMLElement>('#list tr.selected');
        const box = row?.getBoundingClientRect();
        if (!row?.dataset.id || !box?.width) return;
        e.preventDefault();
        openMenu(row.dataset.id, box.left + 60, box.bottom);
        return;
      }
      const step = e.key === 'ArrowDown' || e.key === 'j' ? 1 : e.key === 'ArrowUp' || e.key === 'k' ? -1 : 0;
      if (!step && e.key !== 'n') return;
      e.preventDefault();
      go((n) => {
        const among = walked(n, rows.map((row) => row.r), tree, byId);
        // Inside a request it is about its calls, whatever failed in Requests.
        return step ? walk(n, among, step, places[n.tab].whole) : toNextFailed(n, among, n.inner && n.tab === 'requests' ? isFailed : isBad);
      });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [rows, tree, byId, isBad, places, go, openMenu]);

  const shownEntry = openId(nav);
  const selected = shownEntry ? (byId.get(shownEntry) ?? null) : null;
  const parent = selected?.parentId ? (byId.get(selected.parentId) ?? null) : null;
  const original = selected?.replayOf ? (byId.get(selected.replayOf) ?? null) : null;
  const inside = tab === 'requests' && nav.inner !== null;

  // The same functions on every render, so a row whose entry did not change is not drawn again.
  const onRow = useCallback((id: string) => go((n) => click(n, id)), [go]);
  const onFold = useCallback((id: string) => setCollapsed((s) => toggled(s, id)), []);

  // From what is on screen, so it works after netbridge has stopped, too.
  const onExport = (kind: ExportKind, shownOnly: boolean) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const entries = shownOnly ? exported(tab, filtered, requests) : requests;
    downloadBlob(exportFile(kind, entries, config.version ?? '0.0.0'), `netbridge-export-${stamp}.${kind}`);
  };

  return (
    <>
      <TopBar
        tabs={hasRequests && <Tabs tab={tab} alone={alone} onTab={(to) => go((n) => switchTo(n, to))} />}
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
        withCalls={tab === 'requests'}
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
            setNavigation((n) => ({ ...START, tab: n.tab }));
          },
        }}
      />
      {connection === 'lost' && (
        <div id="lost" role="status">
          netbridge isn't running any more: this is what it had captured, and export still saves it. Once it runs again, the list starts over.
        </div>
      )}
      <UnseenClients clients={unseen} />
      <main className={selected ? 'has-detail' : ''}>
        <RequestTable
          key={tab}
          tab={tab}
          rows={rows}
          tree={tree}
          byId={byId}
          selectedId={nav.selected[tab]}
          onSelect={onRow}
          grouped={grouped && tab === 'calls'}
          collapsed={collapsed}
          onToggleCollapsed={onFold}
          sorted={sorted}
          onSort={(on) => setSortedRun(on ? run : null)}
          place={places[tab]}
          view={view}
          latest={requests.at(-1)?.seq ?? 0}
          failed={isBad}
          menuFor={menuFor}
          onMenu={openMenu}
        >
          {requests.length === 0 && <FirstRun connection={connection} grouped={grouped} onHelp={() => setShowHelp(true)} />}
          {grouped && !hasRequests && rows.length > 0 && listed.length < FIRST_RUN_ROWS && <OutsideNote />}
          {listed.length > 0 && rows.length === 0 && (
            <NothingMatches
              hidden={listed.length}
              what={tab === 'requests' ? 'request' : grouped ? 'row' : 'call'}
              elsewhere={hasRequests && !failedOnly && inOther.length > 0 ? `${inOther.length} in ${tab === 'calls' ? 'Requests' : 'Calls'}` : null}
              onElsewhere={() => go((n) => switchTo(n, otherTab))}
              onClear={() => {
                setFilterText('');
                setPicks(NO_PICKS);
                setFailedOnly(false);
              }}
            />
          )}
        </RequestTable>
        <ErrorBoundary
          resetKey={selected ? `${selected.id} ${selected.state}` : ''}
          fallback={(error) => (
            <div id="detail" className="open">
              <div className="inner">
                <button type="button" className="close" aria-label="close" onClick={close}>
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
            inside={inside}
            came={nav.came}
            stopped={connection === 'lost'}
            onClose={close}
            onOpenRequest={openEntry}
            onOpenCall={(id) => go((n) => openCall(n, id))}
            onSelectEntry={openEntry}
            onSend={onSend}
          />
        </ErrorBoundary>
      </main>
      {/* What ↑ ↓ moved to, read out: the open call is elsewhere on the page. */}
      <div className="sr-only" aria-live="polite">
        {selected ? `${selected.method} ${pathOf(selected.url)} ${statusName(selected) || selected.state}` : ''}
      </div>
      {menu}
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
            setFilterText(onlyHost(filterText, host, requests));
            if (tab === 'requests') go((n) => switchTo(n, 'calls'));
          }}
        />
      )}
    </>
  );
}
