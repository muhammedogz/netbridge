import type { CSSProperties } from 'react';
import { callSteps, startedAt, statusName } from '../../../src/protocol';
import { statusClassOf } from '../filter';
import { fmtWaited, fullStatus, pathOf, stackText, timingTitle } from '../lib';
import { type Tree, placesOfAll } from '../tree';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { CacheTag } from './CacheTag';
import { MockTag } from './MockTag';
import { BAR_CLASS, UrlCell } from './RequestTable';

/** Share of a call's bar spent waiting for the response headers, in %. */
function waitShare(c: CapturedRequest, end: number): number | null {
  const total = end - startedAt(c);
  if (c.ttfbMs == null || total <= 0) return null;
  return Math.min(100, (c.ttfbMs / total) * 100);
}

/** What the status column says of a call. */
function statusText(c: CapturedRequest): string {
  const cls = statusClassOf(c);
  if (c.grpc) return statusName(c);
  return cls === 'error' ? 'err' : cls === 'pending' ? '…' : String(c.status);
}

/** Past this many calls a page's steps are only counted, not numbered call by call. */
const NUMBERED = 200;

/**
 * Which step each call ran in: callSteps() over the calls that started up to
 * and including it, so the numbers always agree with the count. One that a
 * cache answered is in none.
 */
function stepNumbers(calls: readonly CapturedRequest[]): Map<string, number> | null {
  if (calls.length > NUMBERED) return null;
  const sorted = calls.filter((c) => !c.cache).sort((a, b) => startedAt(a) - startedAt(b));
  return new Map(sorted.map((c, i) => [c.id, callSteps(sorted.slice(0, i + 1))]));
}

/** Repeated calls to name with the places they are made from; the rows mark the others. */
const NAMED = 3;

/** Which calls repeat, and where in the code to look for each: `/v1/me from app/layout.tsx:7, app/page.tsx:11`. */
function Repeated({ calls, tree }: { calls: readonly CapturedRequest[]; tree: Tree }) {
  const groups = [...new Set(calls.map((c) => tree.repeats.get(c.id)).filter((same) => same !== undefined))];
  return groups.slice(0, NAMED).map((same) => {
    const places = placesOfAll(same, tree);
    return places.length === 0 ? null : (
      <div key={same[0].id}>
        <code>{same[0].gql?.[0] ?? pathOf(same[0].url)}</code> from {places.join(', ')}
      </div>
    );
  });
}

/**
 * The calls one inbound request made, on a shared time axis: the request
 * starts at 0 and the axis spans until it (or its last call) finished. Calls
 * that waited on each other step down like stairs; parallel ones line up.
 */
export function Waterfall({
  parent,
  tree,
  onSelect,
  hints = true,
}: {
  parent: CapturedRequest;
  tree: Tree;
  onSelect: (id: string) => void;
  /** Whether to say what steps and repeats mean; the overlay bubble has no room. */
  hints?: boolean;
}) {
  const calls = tree.children.get(parent.id) ?? [];
  const now = useNow([parent, ...calls].some((c) => c.state === 'pending'));
  if (calls.length === 0) return <pre>(no outbound calls)</pre>;

  const origin = startedAt(parent);
  const endOf = (r: CapturedRequest) => (r.state === 'pending' ? now : startedAt(r) + (r.durationMs ?? 0));
  const span = Math.max(endOf(parent), ...calls.map(endOf)) - origin || 1;
  const pct = (ms: number) => `${Math.max(0, Math.min(100, (ms / span) * 100))}%`;

  const repeated = calls.filter((c) => tree.repeats.has(c.id)).length;
  const failed = calls.filter((c) => {
    const cls = statusClassOf(c);
    return cls === 'error' || cls === '5xx' || cls === '4xx';
  }).length;
  const cached = calls.filter((c) => c.cache).length;
  const steps = callSteps(calls);
  const stepOf = steps > 1 ? stepNumbers(calls) : null;
  // `NOT_FOUND` needs more room than `404`.
  const longest = Math.max(...calls.map((c) => statusText(c).length));

  return (
    <div className="waterfall">
      <div className="wf-summary">
        <span>
          {calls.length} call{calls.length === 1 ? '' : 's'}
        </span>
        {cached > 0 && (
          <span title="answered by Next.js without a request: from its cache, or with the response to an equal call">
            {cached} cached
          </span>
        )}
        {calls.length - cached > 1 && (
          <span
            className={steps > 1 ? 'warn' : ''}
            title="runs of calls that overlap in time: calls in separate steps waited on each other"
          >
            {steps} sequential step{steps === 1 ? '' : 's'}
          </span>
        )}
        {repeated > 0 && (
          <span className="warn" title="calls with the same method, url and body">
            {repeated} repeated
          </span>
        )}
        {failed > 0 && <span className="bad">{failed} failed</span>}
        {parent.durationMs != null && <span>{parent.durationMs} ms total</span>}
      </div>
      {hints && (steps > 1 || repeated > 0) && (
        <ul className="wf-hints">
          {steps > 1 && (
            <li>
              <b>{steps} steps:</b> these calls ran one after another, each step waiting for the one before. Calls that
              don't need each other's answer can start together, with <code>Promise.all</code>.
            </li>
          )}
          {repeated > 0 && (
            <li>
              <b>{repeated} repeated:</b> the same call ran more than once for this request (marked ×). Make it once
              and share the answer, with React's <code>cache()</code> or by passing it down.
              <Repeated calls={calls} tree={tree} />
            </li>
          )}
        </ul>
      )}
      <div className="wf-rows" style={longest > 4 ? ({ '--wf-status': `${longest}ch` } as CSSProperties) : undefined}>
        {calls.map((c) => {
          const cls = statusClassOf(c);
          const repeats = tree.repeats.get(c.id)?.length;
          return (
            <button
              type="button"
              key={c.id}
              className={`wf-row${stepOf ? ' stepped' : ''}${c.cache ? ' cached' : ''}`}
              onClick={() => onSelect(c.id)}
              title={c.stack ? `${c.url}\n${stackText(c.stack)}` : c.url}
            >
              {stepOf && (
                <span className="wf-step" title={stepOf.has(c.id) ? `step ${stepOf.get(c.id)}` : undefined}>
                  {stepOf.get(c.id)}
                </span>
              )}
              <span className="wf-name">
                {repeats && <span className="tag dup">×{repeats}</span>}
                <MockTag r={c} />
                <CacheTag r={c} />
                <span className={`method ${c.method}`}>{c.method}</span> <UrlCell url={c.url} gql={c.gql} />
              </span>
              <span className={`wf-status ${cls === 'error' ? 'error' : cls ? `status-${cls[0]}` : ''}`} title={fullStatus(c)}>
                {statusText(c)}
              </span>
              <span className="wf-track">
                <span
                  className={`wf-bar ${BAR_CLASS[cls ?? ''] ?? 'pending'}`}
                  style={{ left: pct(startedAt(c) - origin), width: `max(2px, ${pct(endOf(c) - startedAt(c))})` }}
                  title={timingTitle(c)}
                >
                  {waitShare(c, endOf(c)) != null && (
                    <span className="wf-wait" style={{ width: `${waitShare(c, endOf(c))}%` }} />
                  )}
                </span>
              </span>
              <span className="wf-ms">
                {c.durationMs != null ? `${c.durationMs} ms` : <span className="pending">{fmtWaited(now - startedAt(c))}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
