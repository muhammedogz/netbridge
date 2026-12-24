import { statusName, statusOf, statusReason } from '../../../src/protocol';
import type { CapturedRequest } from '../types';

export function StatusBadge({ r }: { r: CapturedRequest }) {
  const code = statusOf(r);
  // A gRPC call that never got to the server has a code all the same.
  if (r.grpc && r.state === 'error')
    return (
      <span className="error" title={r.error}>
        {statusName(r)}
      </span>
    );
  const status =
    code == null ? null : (
      <span className={`status-${String(code)[0]}`} title={r.grpc && statusReason(r)}>
        {statusName(r)}
      </span>
    );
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
        {r.grpc ? null : status} <span className="cut">cut</span>
      </span>
    );
  return status ?? <>?</>;
}
