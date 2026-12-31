import { useMemo, useState } from 'react';
import { comparable, compareCalls, comparisonText, ending, excerpt, lastGood } from '../../../src/compare';
import type { Difference } from '../../../src/compare';
import { startedAt } from '../../../src/protocol';
import { isFailed } from '../filter';
import { fmtClock, fmtMs, pathOf } from '../lib';
import { counted } from '../names';
import type { CapturedRequest } from '../types';
import { CopyButton } from './CopyButton';
import { Modal } from './Modal';

const MAX_CHOICES = 50;
const MAX_VALUE = 400;

/**
 * What a call can be compared with, the newest first: those to the same endpoint, and
 * any other. `first` is the one to begin with: the one that was `given`, or the most telling.
 */
export function choicesFor(r: CapturedRequest, given: CapturedRequest | null, requests: readonly CapturedRequest[]) {
  const others = comparable(requests, r).reverse();
  const before = others.find((e) => startedAt(e) <= startedAt(r));
  const first: CapturedRequest | undefined = given ?? lastGood(requests, r) ?? before ?? others[0];
  const isAlike = new Set(others);
  const alike = others.slice(0, MAX_CHOICES);
  const rest = requests
    .filter((e) => e.source !== 'inbound' && e.id !== r.id && !isAlike.has(e))
    .slice(-MAX_CHOICES)
    .reverse();
  // It may be from long ago.
  if (first && !alike.includes(first) && !rest.includes(first)) (isAlike.has(first) ? alike : rest).push(first);
  return { alike, rest, first };
}

const inShort = (r: CapturedRequest) =>
  [fmtClock(startedAt(r)), ending(r), r.method, pathOf(r.url), r.durationMs != null && fmtMs(r.durationMs), r.mocked && 'mock', r.replayOf && 'replay']
    .filter(Boolean)
    .join('  ');

function Value({ text, failed }: { text: string | undefined; failed: boolean }) {
  if (text === undefined) return <td className="dim">none</td>;
  return <td className={failed ? 'failed' : ''}>{text || <span className="dim">empty</span>}</td>;
}

/** `failed`: which of the two calls went wrong, if only one did. */
function Row({ d, failed }: { d: Difference; failed: [boolean, boolean] }) {
  const [before, after] = excerpt(d.before, d.after, MAX_VALUE);
  return (
    <tr>
      <th scope="row">
        <span className="dim">{d.part}</span> {d.name}
      </th>
      <Value text={before} failed={failed[0]} />
      <Value text={after} failed={failed[1]} />
    </tr>
  );
}

function Choices({ label, calls }: { label: string; calls: readonly CapturedRequest[] }) {
  if (calls.length === 0) return null;
  return (
    <optgroup label={label}>
      {calls.map((c) => (
        <option key={c.id} value={c.id}>
          {inShort(c)}
        </option>
      ))}
    </optgroup>
  );
}

/** What differs between a call and another one. */
export function CompareDialog({
  r,
  given,
  requests,
  onClose,
}: {
  r: CapturedRequest;
  /** The one to begin with, when that is known. */
  given: CapturedRequest | null;
  requests: readonly CapturedRequest[];
  onClose: () => void;
}) {
  // The list as it was when this opened: calls that come in would move the choices.
  const [{ alike, rest, first }] = useState(() => choicesFor(r, given, requests));
  const [other, setOther] = useState<CapturedRequest | undefined>(first);
  const result = useMemo(() => other && compareCalls(other, r), [other, other?.rev, r, r.rev]);

  return (
    <Modal label="compare" className="compare-modal" onClose={onClose}>
      <h2>
        Compare {r.method} {pathOf(r.url)}
      </h2>
      {alike.length + rest.length === 0 ? (
        <div className="modal-label">There is no other call in the list.</div>
      ) : (
        <label className="modal-label compare-with">
          with
          <select data-autofocus value={other?.id ?? ''} onChange={(e) => setOther([...alike, ...rest].find((c) => c.id === e.target.value))}>
            {!other && <option value="">choose a call: there is no other one to this endpoint</option>}
            <Choices label="To the same endpoint" calls={alike} />
            <Choices label="Other calls" calls={rest} />
          </select>
        </label>
      )}
      {other && result && (
        <>
          {result.differences.length === 0 ? (
            <p>No differences found.</p>
          ) : (
            <table className="compare">
              <thead>
                <tr>
                  <th scope="col">{counted(result.differences.length + result.more, 'difference')}</th>
                  <th scope="col">
                    {fmtClock(startedAt(other))}, {ending(other)}
                  </th>
                  <th scope="col">
                    {fmtClock(startedAt(r))}, {ending(r)}
                  </th>
                </tr>
              </thead>
              <tbody key={other.id}>
                {result.differences.map((d, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: two rows can have the same name, and another call gets a table body of its own
                  <Row key={i} d={d} failed={isFailed(other) === isFailed(r) ? [false, false] : [isFailed(other), isFailed(r)]} />
                ))}
              </tbody>
            </table>
          )}
          {result.more > 0 && <p className="modal-label">{result.more} more in the bodies are not listed.</p>}
          {result.hidden.length > 0 && (
            <p className="modal-label">netbridge hid the values of these headers, so they may differ: {result.hidden.join(', ')}</p>
          )}
          {result.quiet.length > 0 && <p className="modal-label">Left out, as they differ with every call: {result.quiet.join(', ')}</p>}
          {result.notes.length > 0 && <p className="modal-label">Also: {result.notes.join('; ')}.</p>}
        </>
      )}
      <div className="modal-actions">
        {other && result && <CopyButton className="modal-left" label="Copy as text" text={() => comparisonText(other, r, result)} />}
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
