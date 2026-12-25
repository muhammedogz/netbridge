import type { CSSProperties } from 'react';
import { startedAt, stepOfEach } from '../../../src/protocol';
import { callsOf } from '../findings';
import { fmtMs, fmtWaited, fullStatus, stackText, timingTitle } from '../lib';
import { callName, pathAndHost } from '../names';
import { outcome } from '../paneText';
import type { Tree } from '../tree';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { CacheTag } from './CacheTag';
import { MockTag } from './MockTag';

/** Share of a call's time spent waiting for the response headers, in %. All of it, when that isn't known. */
function waitShare(c: CapturedRequest, end: number): number {
  const total = end - startedAt(c);
  return c.ttfbMs == null || total <= 0 ? 100 : Math.min(100, (c.ttfbMs / total) * 100);
}

/**
 * The calls one request made, on a shared time axis: the request starts at 0
 * and the axis spans until it (or its last call) finished. The number in
 * front says in which step a call ran; those of one step overlap.
 */
export function Waterfall({
  parent,
  tree,
  onSelect,
  marked,
  came = null,
}: {
  parent: CapturedRequest;
  tree: Tree;
  onSelect: (id: string) => void;
  /** Calls that the open explanation is about. */
  marked?: readonly CapturedRequest[];
  /** The call that led here. */
  came?: string | null;
}) {
  const calls = callsOf(parent, tree);
  const now = useNow([parent, ...calls].some((c) => c.state === 'pending'));
  if (calls.length === 0) return <p className="pane-note">No calls are left of this request.</p>;

  const origin = startedAt(parent);
  const endOf = (r: CapturedRequest) => (r.state === 'pending' ? now : startedAt(r) + (r.durationMs ?? 0));
  // Not Math.max(...): there can be thousands.
  const span = calls.reduce((end, c) => Math.max(end, endOf(c)), endOf(parent)) - origin || 1;
  const pct = (ms: number) => Math.max(0, Math.min(100, (ms / span) * 100));

  const steps = stepOfEach(calls);
  const several = [...steps.values()].some((step) => step > 1);
  // `NOT_FOUND` needs more room than `404`.
  const longest = calls.reduce((n, c) => Math.max(n, outcome(c).code.length), 0);
  let last = 0;

  return (
    <div className="trace" style={longest > 4 ? ({ '--trace-status': `${longest}ch` } as CSSProperties) : undefined}>
      {calls.map((c) => {
        const { code, tone } = outcome(c);
        const step = several ? steps.get(c) : undefined;
        const first = step !== undefined && step !== last;
        if (step !== undefined) last = step;
        const left = pct(startedAt(c) - origin);
        const wait = waitShare(c, endOf(c));
        return (
          <button
            type="button"
            key={c.id}
            className={`trace-row${first && step > 1 ? ' step' : ''}${marked?.includes(c) ? ' marked' : ''}${c.id === came ? ' came' : ''}`}
            onClick={() => onSelect(c.id)}
            title={[c.id === came && 'the call you came from', `${c.method} ${c.url}`, c.stack && stackText(c.stack)].filter(Boolean).join('\n')}
          >
            <span className="dim" title={first ? `step ${step}` : undefined}>
              {first && step}
            </span>
            <span className={`code ${tone}`} title={fullStatus(c)}>
              {code}
            </span>
            <span className="trace-ms">
              {c.durationMs != null ? fmtMs(c.durationMs) : <span className="pending">{fmtWaited(now - startedAt(c))}</span>}
            </span>
            <span className="trace-name">
              <span>{callName(c)}</span>
              <MockTag r={c} />
              <CacheTag r={c} />
              <span className="dim">{pathAndHost(c.url).host}</span>
            </span>
            <span className="track">
              <span
                className={`bar ${tone}`}
                style={{ left: `min(${left}%, 100% - 2px)`, width: `max(2px, ${Math.min(100 - left, pct(endOf(c) - startedAt(c)))}%)` }}
                title={timingTitle(c)}
              >
                <span style={{ width: `${wait}%` }} />
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
