import type { CapturedRequest } from '../types';

export function StatusBadge({ r }: { r: CapturedRequest }) {
  const status = r.status == null ? null : <span className={`status-${String(r.status)[0]}`}>{r.status}</span>;
  if (r.state === 'error')
    return (
      <span title={r.error}>
        {status} <span className="error">ERR</span>
      </span>
    );
  if (r.state !== 'done') {
    // Headers in, body still coming: a stream.
    return (
      <span title={status ? 'headers received, body still arriving' : undefined}>
        {status} <span className="pending">…</span>
      </span>
    );
  }
  if (r.cancelled)
    return (
      <span title="the app stopped reading before the body ended">
        {status} <span className="cut">cut</span>
      </span>
    );
  return status ?? <>?</>;
}
