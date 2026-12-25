import { useState } from 'react';
import type { CapturedRequest } from '../types';
import { REDACTED } from '../../../src/protocol';
import { type ResendPayload, headersText, isRead, parseHeadersText, resendRequest } from '../lib';
import { Modal } from './Modal';

const COMMON_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

interface Draft {
  method: string;
  url: string;
  headersText: string;
  body: string;
  bodyEncoding: 'utf8' | 'base64';
}

function draftFrom(r: CapturedRequest): Draft {
  return {
    method: r.method,
    url: r.url,
    headersText: headersText(r.reqHeaders),
    body: r.reqBody ?? '',
    bodyEncoding: r.reqBodyEncoding ?? 'utf8',
  };
}

/** The body, if it was edited. A text box drops the CR of a line break, which multipart bodies need. */
function editedBody(r: CapturedRequest, draft: Draft): Pick<ResendPayload, 'body' | 'bodyEncoding'> {
  const before = r.reqBody ?? '';
  if (draft.body === before) return {};
  if (draft.body === '') return { body: null };
  const body = before.includes('\r\n') ? draft.body.replace(/\r?\n/g, '\r\n') : draft.body;
  return { body, bodyEncoding: draft.bodyEncoding };
}

export function ResendDialog({
  r,
  onClose,
  onSend,
}: {
  r: CapturedRequest;
  onClose: () => void;
  /** Called as it is sent: what it returns takes the id of the replay. */
  onSend: (of: string) => (id: string) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(r));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const redacted = draft.headersText.includes(REDACTED);
  const hasDpop = Object.keys(parseHeadersText(draft.headersText)).some(
    (k) => k.toLowerCase() === 'dpop'
  );
  const isBinary = draft.bodyEncoding === 'base64';
  const method = draft.method.trim().toUpperCase();
  // The collector's rule for one that wasn't edited, see parseResend().
  const leavesBody = r.reqBody && draft.body === r.reqBody && isRead(method) && method !== r.method;

  const submit = async () => {
    setPending(true);
    setError(null);
    const onSent = onSend(r.id);
    try {
      const entry = await resendRequest({
        id: r.id,
        method,
        url: draft.url.trim(),
        headers: Object.fromEntries(
          Object.entries(parseHeadersText(draft.headersText)).map(([name, value]) => [name, [value].flat().join(', ')])
        ),
        // A line deleted from the box is a header not to send.
        replaceHeaders: true,
        ...editedBody(r, draft),
      });
      onSent(entry.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  };

  return (
    <Modal label="edit and resend request" onClose={onClose}>
        <h2>Edit and resend</h2>
        {redacted && (
          <div className="modal-note">
            What reads {REDACTED} was hidden at capture, and a header with it is left out. Paste the real value to
            send it.
          </div>
        )}
        {hasDpop && (
          <div className="modal-note">
            The DPoP proof is for this very request and counts once: the server will likely reject the resend.
          </div>
        )}
        {leavesBody ? (
          <div className="modal-note">
            A {method} goes out without the captured body. Edit the body to send one along.
          </div>
        ) : (
          r.reqBodyTruncated && (
            <div className="modal-note">
              The body was cut at capture: only the captured part is sent.
            </div>
          )
        )}
        <div className="modal-row">
          <input
            className="modal-method"
            list="resend-methods"
            value={draft.method}
            disabled={pending}
            onChange={(e) => setDraft((d) => ({ ...d, method: e.target.value }))}
            aria-label="method"
          />
          <datalist id="resend-methods">
            {COMMON_METHODS.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <input
            className="modal-url"
            data-autofocus
            value={draft.url}
            disabled={pending}
            onChange={(e) => setDraft((d) => ({ ...d, url: e.target.value }))}
            aria-label="url"
            placeholder="https://…"
          />
        </div>
        <label className="modal-label" htmlFor="resend-headers">
          Headers, one "Key: value" per line
        </label>
        <textarea
          id="resend-headers"
          className="modal-text"
          rows={6}
          value={draft.headersText}
          disabled={pending}
          onChange={(e) => setDraft((d) => ({ ...d, headersText: e.target.value }))}
          aria-label="headers"
        />
        <label className="modal-label" htmlFor="resend-body">
          Body
          {isBinary && (
            <>
              {' '}
              <span className="badge">Binary, sent as it is</span>
              <button
                type="button"
                className="iconbtn"
                disabled={pending}
                onClick={() => setDraft((d) => ({ ...d, body: '', bodyEncoding: 'utf8' }))}
              >
                Clear body
              </button>
            </>
          )}
        </label>
        <textarea
          id="resend-body"
          className="modal-text"
          rows={8}
          value={draft.body}
          readOnly={isBinary}
          disabled={pending}
          onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
          aria-label="body"
        />
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <button type="button" disabled={pending} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="modal-send" disabled={pending} onClick={submit}>
            {pending ? 'Sending…' : 'Resend'}
          </button>
        </div>
    </Modal>
  );
}
