import { useEffect, useState } from 'react';
import type { CapturedRequest } from '../types';
import { REDACTED } from '../../../src/protocol';
import { type ResendPayload, headersText, isRead, parseHeadersText, resendRequest } from '../lib';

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
  onResent,
}: {
  r: CapturedRequest;
  onClose: () => void;
  onResent: (id: string) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(r));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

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
      onResent(entry.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click is a mouse shortcut; Esc and cancel close it too
    <div
      className="resend-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-label="edit and resend request">
        <h3>edit &amp; resend</h3>
        {redacted && (
          <div className="modal-note">
            what reads {REDACTED} was hidden at capture, and a header with it is dropped on
            send — paste the real value to include it
          </div>
        )}
        {hasDpop && (
          <div className="modal-note">
            DPoP proof is bound to this request's method, URL and token (single-use jti) — a
            resend will likely be rejected
          </div>
        )}
        {leavesBody ? (
          <div className="modal-note">
            a {method} goes out without the captured body — edit the body to send one along
          </div>
        ) : (
          r.reqBodyTruncated && (
            <div className="modal-note">
              body was truncated at capture — only the captured bytes will be sent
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
            value={draft.url}
            disabled={pending}
            onChange={(e) => setDraft((d) => ({ ...d, url: e.target.value }))}
            aria-label="url"
            placeholder="https://…"
          />
        </div>
        <label className="modal-label" htmlFor="resend-headers">
          headers — one "Key: value" per line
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
          body
          {isBinary && (
            <>
              {' '}
              <span className="badge">binary — resent verbatim</span>
              <button
                type="button"
                className="iconbtn"
                disabled={pending}
                onClick={() => setDraft((d) => ({ ...d, body: '', bodyEncoding: 'utf8' }))}
              >
                clear body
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
            cancel
          </button>
          <button type="button" className="modal-send" disabled={pending} onClick={submit}>
            {pending ? 'sending…' : 'resend'}
          </button>
        </div>
      </div>
    </div>
  );
}
