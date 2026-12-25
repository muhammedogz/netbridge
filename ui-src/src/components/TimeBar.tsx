import { startedAt } from '../../../src/protocol';
import { isFailed } from '../filter';
import { fmtMs, pathOf } from '../lib';
import type { CapturedRequest } from '../types';

/** More calls than these are not told apart in a bar of this size. */
const DRAWN = 60;

/**
 * When calls ran within the request that made them, on the time of that
 * request: a call has its own bar, and a request has those of all its calls.
 * Calls that waited for each other step along, parallel ones overlap.
 */
export function TimeBar({ bars, parent, end, now }: { bars: readonly CapturedRequest[]; parent: CapturedRequest; end: number; now: number }) {
  const from = startedAt(parent);
  const span = end - from || 1;
  const share = (ms: number) => Math.max(0, Math.min(100, (ms / span) * 100));
  // The failed ones last, on top: a longer call would hide them.
  const drawn = [...bars].sort((a, b) => Number(isFailed(a)) - Number(isFailed(b))).slice(-DRAWN);
  const own = bars.length === 1 && bars[0] !== parent ? bars[0] : undefined;
  const title = own
    ? `starts ${fmtMs(startedAt(own) - from)} into ${parent.method} ${pathOf(parent.url)}`
    : `when its ${bars.length} calls ran, in ${fmtMs(span)}`;
  return (
    <span className="tl" title={title}>
      {drawn.map((r) => {
        const start = startedAt(r);
        const took = r.state === 'pending' ? now - start : (r.durationMs ?? 0);
        const left = share(start - from);
        return (
          <span
            key={r.id}
            className={`tl-bar${isFailed(r) ? ' failed' : ''}${r.state === 'pending' ? ' pending' : ''}`}
            style={{ left: `min(${left}%, 100% - 2px)`, width: `max(2px, ${Math.min(100 - left, share(took))}%)` }}
          />
        );
      })}
    </span>
  );
}

/** When a request ended, or the last of its calls did. */
export function endOfAll(parent: CapturedRequest, calls: readonly CapturedRequest[], now: number): number {
  const endOf = (r: CapturedRequest) => (r.state === 'pending' ? now : startedAt(r) + (r.durationMs ?? 0));
  return calls.reduce((end, c) => Math.max(end, endOf(c)), endOf(parent));
}
