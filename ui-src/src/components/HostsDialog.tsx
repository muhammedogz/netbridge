import { useMemo } from 'react';
import { hostStats } from '../../../src/protocol';
import { fmtBytes } from '../lib';
import type { CapturedRequest } from '../types';
import { Modal } from './Modal';

function ms(v: number | undefined): string {
  return v == null ? '' : `${v} ms`;
}

/**
 * Every backend the app called, with its call count, failures and timing.
 * Picking a host narrows the list to it.
 */
export function HostsDialog({
  requests,
  onPick,
  onClose,
}: {
  requests: readonly CapturedRequest[];
  onPick: (host: string) => void;
  onClose: () => void;
}) {
  const stats = useMemo(() => hostStats(requests, (r) => r.size ?? 0), [requests]);
  const slowest = Math.max(0, ...stats.map((s) => s.p95 ?? 0));

  return (
    <Modal label="hosts" className="hosts-modal" onClose={onClose}>
        <h3>hosts</h3>
        <div className="modal-label">
          outbound calls per backend, across everything captured except calls answered by a mock rule or a cache. p50 and
          p95 are over finished calls; click a host to filter the list to it.
        </div>
        {stats.length === 0 ? (
          <div className="modal-label">no outbound calls yet</div>
        ) : (
          <table className="hosts">
            <thead>
              <tr>
                <th>host</th>
                <th>calls</th>
                <th>failed</th>
                <th>p50</th>
                <th>p95</th>
                <th>max</th>
                <th>received</th>
              </tr>
            </thead>
            <tbody>
              {stats.map((s) => (
                <tr key={s.host} onClick={() => onPick(s.host)} title={`show only ${s.host}`}>
                  <td className="hosts-name">
                    {/* Its click reaches the row: this is the way in by keyboard. */}
                    <button type="button" className="linkbtn">
                      {s.host}
                    </button>
                  </td>
                  <td>
                    {s.calls}
                    {s.pending ? <span className="pending"> ({s.pending} running)</span> : null}
                  </td>
                  <td className={s.failed ? 'error' : ''}>{s.failed || ''}</td>
                  <td>{ms(s.p50)}</td>
                  <td>
                    <span className="hosts-bar-wrap">
                      <span className="hosts-bar" style={{ width: `${slowest ? ((s.p95 ?? 0) / slowest) * 100 : 0}%` }} />
                      <span>{ms(s.p95)}</span>
                    </span>
                  </td>
                  <td>{ms(s.max)}</td>
                  <td>{fmtBytes(s.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            close
          </button>
        </div>
    </Modal>
  );
}
