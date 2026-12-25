/**
 * The --overlay bubble, shown in an iframe on the app's pages. Collapsed it
 * is a pill summing up the server's calls for the page: those of the page
 * request itself and of everything the page asked its server for since.
 * Expanded it lists these requests with the waterfall of the one picked.
 *
 * It polls short summaries (no bodies), so it stays cheap however much the
 * collector holds.
 */
import { StrictMode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { startedAt } from '../../src/protocol';
import type { EntrySummary, Health } from '../../src/protocol';
import { Waterfall } from './components/Waterfall';
import { isFailed } from './filter';
import { failedCalls, findings } from './findings';
import { pathOf } from './lib';
import { counted } from './names';
import { startSettings } from './settings';
import { type Tree, buildTree } from './tree';
import type { CapturedRequest } from './types';
import './styles.css';
import './overlay.css';

const POLL_MS = 1500;
/** Newest entries to ask for, calls included. */
const MAX_ROWS = 500;
const params = new URLSearchParams(location.search);
/** The inbound request that answered with this page. */
const trace = params.get('trace') ?? '';
/** When the page began to load, by the browser's clock. */
const pageStart = Number(params.get('since')) || Date.now();

type Summary = EntrySummary & CapturedRequest;

/** How far the app's clock is ahead of the browser's: in WSL, a VM or a container it is another one. */
async function clockSkew(): Promise<number> {
  const asked = Date.now();
  const { now } = (await (await fetch('/api/health')).json()) as Health;
  return now - (asked + Date.now()) / 2;
}

/** What was captured since the page began to load. */
async function load(): Promise<Summary[]> {
  const since = Math.floor(pageStart + (await clockSkew()));
  const res = await fetch(`/api/requests?summary=1&since=${since}&limit=${MAX_ROWS}`);
  const list = (await res.json()) as EntrySummary[];
  // `since` goes by when an entry last changed: a request of the page before
  // this one may have ended just now. Any other page was loaded in another tab.
  return list
    .filter((e) => e.source !== 'inbound' || e.id === trace || (e.kind !== 'page' && startedAt(e) >= since))
    .map((e, i) => ({ ...e, seq: i + 1 }) as Summary);
}

/** Show an entry in the netbridge UI, always in the same tab. */
function openInNetbridge(id: string): void {
  window.open(`/#${encodeURIComponent(id)}`, 'netbridge')?.focus();
}

/** `6 calls, 1 failed, 3 in sequence, me called twice` */
function summaryOf(e: Summary, tree: Tree): string {
  const calls = tree.children.get(e.id) ?? [];
  const cached = calls.filter((c) => c.cache).length;
  const found = [failedCalls(e, tree), ...findings(e, tree)].filter((f) => f !== null);
  return [counted(calls.length, 'call'), ...(cached ? [`${cached} cached`] : []), ...found.map((f) => f.text)].join(', ');
}

const isPage = (e: Summary) => e.kind === 'page' || e.kind === 'navigation';

/** Tell the page how big the iframe should be. */
function useSize(ref: React.RefObject<HTMLDivElement | null>, radius: number) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const post = () => {
      const { width, height } = el.getBoundingClientRect();
      parent.postMessage({ netbridge: 'size', width: Math.ceil(width), height: Math.ceil(height), radius }, '*');
    };
    post();
    const ro = new ResizeObserver(post);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, radius]);
}

function Overlay() {
  const [entries, setEntries] = useState<Summary[]>([]);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [version, setVersion] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);
  useSize(boxRef, open ? 10 : 16);

  const inbound = useMemo(() => entries.filter((e) => e.source === 'inbound'), [entries]);
  const latest = inbound[inbound.length - 1];
  const shownId = picked ?? latest?.id ?? trace;

  useEffect(() => {
    fetch('/api/config')
      .then((res) => res.json())
      .then((c) => setVersion(typeof c.version === 'string' ? c.version : ''))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let stop = false;
    const poll = async () => {
      try {
        const list = await load();
        if (stop) return;
        setEntries(list);
        setOffline(false);
      } catch {
        if (!stop) setOffline(true);
      }
    };
    poll();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') poll();
    }, POLL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);

  const shown = inbound.find((e) => e.id === shownId);
  const tree = useMemo(() => buildTree(entries, (e) => (e as Summary).key), [entries]);
  // The pill counts from the last page the user went to: a single-page app
  // is one page load that can last all day.
  const from = Math.max(0, inbound.map(isPage).lastIndexOf(true));
  const calls = inbound.slice(from).flatMap((e) => tree.children.get(e.id) ?? []);
  const failed = calls.filter(isFailed).length;
  const repeated = calls.filter((c) => tree.repeats.has(c.id)).length;
  const cached = calls.filter((c) => c.cache).length;
  const tone = offline ? 'off' : failed ? 'bad' : repeated ? 'warn' : 'ok';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  if (!open) {
    return (
      <div ref={boxRef} className="ov-pill-wrap">
        <button
          type="button"
          className="ov-pill"
          title="netbridge: server calls of this page"
          onClick={() => {
            // What is being read must not change under the reader when another request comes in.
            setPicked(latest?.id ?? null);
            setOpen(true);
          }}
        >
          <span className={`ov-dot ${tone}`} />
          <span className="ov-brand">nb</span>
          {offline ? (
            <span>offline</span>
          ) : (
            <span>
              {calls.length} call{calls.length === 1 ? '' : 's'}
              {cached ? ` · ${cached} cached` : ''}
              {repeated ? ` · ${repeated} repeated` : ''}
              {failed ? ` · ${failed} failed` : ''}
            </span>
          )}
        </button>
      </div>
    );
  }

  return (
    <div ref={boxRef} className="ov-panel">
      <div className="ov-head">
        <span className={`ov-dot ${tone}`} />
        <strong>netbridge</strong>
        {version && <span className="ov-dim">v{version}</span>}
        <span className="ov-dim">· server calls per request</span>
        <button type="button" className="ov-link" onClick={() => openInNetbridge(shownId)}>
          open in netbridge ↗
        </button>
        <button type="button" className="ov-close" aria-label="close" onClick={() => setOpen(false)}>
          ✕
        </button>
      </div>
      <div className="ov-body">
        <div className="ov-list">
          {[...inbound].reverse().map((e) => (
            <button
              type="button"
              key={e.id}
              className={`ov-item${e.id === shownId ? ' on' : ''}`}
              onClick={() => setPicked(e.id)}
              title={e.url}
            >
              <span className={`method ${e.method}`}>{e.method}</span>
              {e.kind && <span className={`tag kind ${e.kind}`}>{e.kind === 'navigation' ? 'nav' : e.kind}</span>}
              <span className="ov-path">
                {e.serverAction?.name ? `${e.serverAction.name} · ${pathOf(e.url)}` : pathOf(e.url)}
              </span>
              <span className="ov-dim" title="outbound calls">
                {tree.children.get(e.id)?.length ?? 0}
              </span>
            </button>
          ))}
          {inbound.length === 0 && <div className="ov-dim">nothing recorded yet</div>}
        </div>
        <div className="ov-detail">
          {shown ? (
            <>
              <p className="ov-summary">{summaryOf(shown, tree)}</p>
              <Waterfall parent={shown} tree={tree} onSelect={openInNetbridge} />
            </>
          ) : (
            <div className="ov-dim">no outbound calls recorded for this request</div>
          )}
        </div>
      </div>
    </div>
  );
}

startSettings();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Overlay />
  </StrictMode>
);
