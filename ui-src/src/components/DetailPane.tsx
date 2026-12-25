import { ArrowLeft, Download, FlaskConical, Pencil, RotateCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { prettyJson } from '../../../src/json';
import { cacheText, hasRedacted, noBody, readableBody, startedAt, statusReason } from '../../../src/protocol';
import { isFailed } from '../filter';
import type { CapturedRequest } from '../types';
import {
  type Message,
  contentType,
  cutNote,
  downloadBody,
  downloadEntry,
  fmtClock,
  fmtMs,
  fmtWaited,
  headersText,
  messageOf,
  mockText,
  numbersNote,
  pathOf,
  resendRequest,
  timingTitle,
} from '../lib';
import { type Tree, placesOfAll } from '../tree';
import { useNow } from '../useNow';
import { CalledFrom } from './CodePlace';
import { CopyButton } from './CopyButton';
import { CopyMenu } from './CopyMenu';
import { GraphqlErrors, GraphqlRequest } from './Graphql';
import { JsonView } from './JsonView';
import { MockEditor, draftFromEntry } from './Mocks';
import { ResendDialog } from './ResendDialog';
import { KIND_TITLE } from './RequestTable';
import { StatusBadge } from './StatusBadge';
import { SseBody, TimingSection } from './Stream';
import { TokensSection, fromHeaders, staleToken, tokensInBody } from './Tokens';
import { Waterfall } from './Waterfall';

type Kind = 'response' | 'request';
type Tab = Kind | 'calls';

const WIDTH_KEY = 'netbridge-detail-width';

function storedWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    return n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Drag handle on the pane's left edge. The width it sets is still clamped by
 * the CSS min/max, so the request list always keeps room for its name column.
 */
function Resizer({ onResize, onDone }: { onResize: (px: number) => void; onDone: (px: number) => void }) {
  const [dragging, setDragging] = useState(false);
  return (
    <div
      className={`resizer${dragging ? ' dragging' : ''}`}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
      }}
      onPointerMove={(e) => {
        if (!dragging) return;
        const main = e.currentTarget.parentElement?.getBoundingClientRect();
        if (main) onResize(Math.round(main.right - e.clientX));
      }}
      onPointerUp={(e) => {
        setDragging(false);
        // Persist the width the pane actually got after the CSS clamp.
        const pane = e.currentTarget.nextElementSibling;
        if (pane) onDone(Math.round(pane.getBoundingClientRect().width));
      }}
    />
  );
}

function HeadersGrid({ headers }: { headers?: Record<string, string> }) {
  const entries = Object.entries(headers || {});
  if (!entries.length)
    return (
      <div className="kv">
        <span className="k">—</span>
        <span className="v" />
      </div>
    );
  return (
    <div className="kv">
      {entries.map(([k, v]) => (
        <span key={k} style={{ display: 'contents' }}>
          <span className="k">{k}</span>
          <span className="v">{v}</span>
        </span>
      ))}
    </div>
  );
}

function HeadersSection({ title, headers }: { title: string; headers?: Record<string, string> }) {
  return (
    <div className="section">
      <div className="sec-head">
        <h3>{title}</h3>
        <CopyButton text={() => headersText(headers)} />
      </div>
      <HeadersGrid headers={headers} />
    </div>
  );
}

/** The headers of a response, and those that came after its body, if any. */
function ResponseHeaders({ r }: { r: CapturedRequest }) {
  return (
    <>
      <HeadersSection title="response headers" headers={r.resHeaders} />
      {r.resTrailers && <HeadersSection title="response trailers" headers={r.resTrailers} />}
    </>
  );
}

/** Characters of a body to draw: longer text freezes the page, and nobody reads base64. */
const DRAWN = { utf8: 1_000_000, base64: 4096 };

/** A body that is an image, drawn. */
function BodyImage({ m }: { m: Message }) {
  const type = contentType(m.headers);
  if (!type.startsWith('image/') || !m.body || m.truncated) return null;
  const data = m.encoding === 'base64' ? `;base64,${m.body}` : `,${encodeURIComponent(m.body)}`;
  return <img className="body-image" src={`data:${type}${data}`} alt="" />;
}

/** Longest JSON text drawn as a tree; past it, the plain text is quicker. */
const TREE_CHARS = 8_000_000;

function BodySection({ r, kind }: { r: CapturedRequest; kind: Kind }) {
  const m = messageOf(r, kind);
  const { headers, body, truncated } = m;
  const type = headers?.['content-type'];
  // biome-ignore lint/correctness/useExhaustiveDependencies: `m` is made anew each time; these are what is read of it
  const [readable, pretty, numbers] = useMemo(() => {
    const plain = readableBody(m);
    return [plain, plain === undefined ? null : prettyJson(plain, truncated), numbersNote(m)];
  }, [body, m.encoding, truncated, type]);
  const encoding = readable === undefined ? m.encoding : 'utf8';
  const text = pretty ?? readable ?? body ?? '';
  const drawn = text.slice(0, DRAWN[encoding ?? 'utf8']);
  const [asText, setAsText] = useState(false);
  const tree = pretty != null && pretty.length <= TREE_CHARS && !asText;

  return (
    <>
      <div className="section">
        <div className="sec-head">
          <h3>{kind} body</h3>
          {pretty != null && pretty.length <= TREE_CHARS && (
            <button
              type="button"
              className="iconbtn"
              title={asText ? 'coloured, with blocks that fold' : 'plain text, for selecting and the browser\'s find'}
              onClick={() => setAsText((v) => !v)}
            >
              {asText ? 'as tree' : 'as text'}
            </button>
          )}
          {body && (
            <>
              <CopyButton text={text} />
              <button type="button" className="iconbtn" onClick={() => downloadBody(r, kind)}>
                download
              </button>
            </>
          )}
        </div>
        {!body ? (
          <pre>{noBody(r, kind)}</pre>
        ) : (
          <>
            {(encoding === 'base64' || numbers || truncated) && (
              <div className="flags on-body">
                {encoding === 'base64' && <span className="badge">binary · base64</span>}
                {numbers && (
                  <span className="badge" title={numbers}>
                    protobuf · fields by number
                  </span>
                )}
                {truncated && (
                  <span className="badge" title="NETBRIDGE_BODY_LIMIT sets how much of a body is kept">
                    truncated · {cutNote(m)}
                  </span>
                )}
              </div>
            )}
            <BodyImage m={m} />
            {kind === 'response' && encoding !== 'base64' && contentType(headers) === 'text/event-stream' ? (
              <SseBody text={body} />
            ) : tree ? (
              <JsonView key={`${r.id} ${kind} ${pretty.length}`} pretty={pretty} truncated={truncated} />
            ) : (
              <pre>
                {drawn}
                {drawn.length < text.length && '…'}
              </pre>
            )}
            {!tree && drawn.length < text.length && (
              <div className="body-note">only the beginning is drawn here: copy and download have all of it</div>
            )}
          </>
        )}
      </div>
      {kind === 'response' ? <ResponseHeaders r={r} /> : <HeadersSection title="request headers" headers={headers} />}
    </>
  );
}

/** JWTs in the response, found once per body: it is parsed for that. */
function ResponseTokens({ r }: { r: CapturedRequest }) {
  const tokens = useMemo(() => tokensInBody(r.resBody, r.resBodyEncoding), [r.resBody, r.resBodyEncoding]);
  return <TokensSection tokens={tokens} at={startedAt(r)} title="tokens in the response" />;
}

export function DetailPane({
  r,
  parent,
  original,
  tree,
  onClose,
  onOpenRequest,
  onOpenCall,
  onSelectEntry,
}: {
  r: CapturedRequest | null;
  /** The inbound request `r` was made for, when it is still in the buffer. */
  parent: CapturedRequest | null;
  /** The request `r` replays, when it is still in the buffer. */
  original: CapturedRequest | null;
  tree: Tree;
  /** The call was opened from within its request, in Requests. */
  inside: boolean;
  /** What Esc does: from a call inside a request, back to the request. */
  onClose: () => void;
  /** Shows a request in Requests, or goes back to it when `inside`. */
  onOpenRequest: (id: string) => void;
  /** Opens a call from the waterfall of the open request. */
  onOpenCall: (id: string) => void;
  /** Goes to any other entry, such as a replay or its original. */
  onSelectEntry: (id: string) => void;
}) {
  /** The tab the user picked last; the next entry opens on it too, unless that one failed. */
  const [picked, setPicked] = useState<Tab>('response');
  const [opened, setOpened] = useState<{ id?: string; tab: Tab }>({ tab: 'response' });
  let { tab } = opened;
  if (opened.id !== r?.id) {
    // Decided once, when it is selected: a call that fails later doesn't take the tab away from its reader.
    tab = r && isFailed(r) ? 'response' : picked;
    setOpened({ id: r?.id, tab });
  }
  const [mocking, setMocking] = useState(false);
  const inbound = r?.source === 'inbound';
  // Inbound requests have no captured bodies: their calls are the point.
  const shownTab: Tab = inbound ? (tab === 'request' ? 'request' : 'calls') : tab === 'calls' ? 'response' : tab;
  const repeats = r ? tree.repeats.get(r.id) : undefined;
  const stale = r ? staleToken(r) : null;
  const now = useNow(r?.state === 'pending');
  const [width, setWidth] = useState(storedWidth);
  const [editing, setEditing] = useState(false);
  // Id of the entry with a resend in flight — survives selection changes so
  // the button state can't be reset out from under a pending send.
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  // The entry currently on screen; in-flight resends check it when they
  // settle so they never hijack the selection or mislabel another entry.
  const currentIdRef = useRef<string | null>(null);
  currentIdRef.current = r?.id ?? null;

  // Selecting another entry must not carry over an open editor or stale state.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on a new entry id
  useEffect(() => {
    setEditing(false);
    setMocking(false);
    setResendError(null);
  }, [r?.id]);

  // Success feedback is the selection jumping to the new replay entry —
  // but only while the user is still looking at the entry they resent.
  const resendAsIs = async (id: string) => {
    setResendingId(id);
    setResendError(null);
    try {
      const entry = await resendRequest({ id });
      if (currentIdRef.current === id) onSelectEntry(entry.id);
    } catch (err) {
      if (currentIdRef.current === id) {
        setResendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setResendingId((cur) => (cur === id ? null : cur));
    }
  };

  const asIsWarnings = r
    ? [
        r.reqBodyTruncated ? 'body was truncated at capture' : null,
        hasRedacted(r.reqHeaders)
          ? 'redacted header values will be dropped'
          : null,
      ].filter(Boolean)
    : [];

  return (
    <>
      {r && (
        <Resizer
          onResize={setWidth}
          onDone={(px) => {
            setWidth(px);
            try {
              localStorage.setItem(WIDTH_KEY, String(px));
            } catch {
              /* ignore */
            }
          }}
        />
      )}
    <div id="detail" className={r ? 'open' : ''} style={r && width ? { width } : undefined}>
      {r && (
        <div className="inner">
          <button type="button" className="close" aria-label="close the detail pane" title="close (Esc)" onClick={onClose}>
            <span className="close-x">✕</span>
            <span className="close-back">
              <ArrowLeft aria-hidden /> list
            </span>
          </button>
          <h2>
            <span className={`method ${r.method}`}>{r.method}</span> {r.url}{' '}
            <CopyButton text={r.url} label="copy url" />
          </h2>
          {r.hops && (
            <ol className="hoplist" title="the redirects that were followed">
              {r.hops.map((h, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the hops of one call never reorder
                <li key={i}>
                  {h.status ?? '…'} {h.method} {h.url}
                </li>
              ))}
            </ol>
          )}
          <div className="facts-wrap">
          <div className="facts">
            <span className="fact status">
              <StatusBadge r={r} /> {r.state === 'done' && !r.cancelled && statusReason(r)}
            </span>
            <span className="fact" title={timingTitle(r)}>
              {r.durationMs != null ? fmtMs(r.durationMs) : `waiting for ${fmtWaited(now - startedAt(r))}`}
            </span>
            <span className="fact" title={`started ${new Date(startedAt(r)).toLocaleString()}`}>
              at {fmtClock(startedAt(r))}
            </span>
            {r.kind && (
              <span className="fact" title={KIND_TITLE[r.kind]}>
                {r.kind}
              </span>
            )}
            <span className="fact" title="what made the call, and the process it ran in">
              {r.source || ''}
              {r.http2 && ' over HTTP/2'}
              {r.pid != null && ` · pid ${r.pid}`}
            </span>
            {r.parentId && (
              <button
                type="button"
                className="fact link"
                title="the inbound request this call was made for"
                disabled={!parent}
                onClick={() => onOpenRequest(r.parentId as string)}
              >
                for {parent ? `${parent.method} ${pathOf(parent.url)}` : 'an inbound request no longer in the list'}
              </button>
            )}
            {r.replayOf && (
              <button
                type="button"
                className="fact link"
                title="jump to the original request"
                disabled={!original}
                onClick={() => onSelectEntry(r.replayOf as string)}
              >
                replay of {original ? `#${original.seq}` : 'a request no longer in the list'}
              </button>
            )}
          </div>
          </div>
          {r.stack && <CalledFrom stack={r.stack} />}
          {(repeats || r.serverAction || r.gql || r.gqlErrors || stale || r.mocked || r.cache || r.cancelled) && (
            <div className="flags">
              {repeats && (
                <span
                  className="badge dup"
                  title={['same method, url and body under the same inbound request', ...placesOfAll(repeats, tree)].join('\n')}
                >
                  ran {repeats.length}× for this request
                </span>
              )}
              {r.serverAction && (
                <span className="badge gql" title={`action id ${r.serverAction.id}`}>
                  server action {r.serverAction.name ?? r.serverAction.id}
                  {r.serverAction.file ? ` · ${r.serverAction.file}` : ''}
                </span>
              )}
              {r.gql && <span className="badge gql">GraphQL {r.gql.join(', ')}</span>}
              {r.gqlErrors && (
                <span className="badge bad" title={r.gqlErrors.join('\n')}>
                  {r.gqlErrors.length} GraphQL error{r.gqlErrors.length === 1 ? '' : 's'}
                </span>
              )}
              {stale && (
                <span className="badge bad" title="a JWT in the request headers: see the Request tab">
                  {stale}
                </span>
              )}
              {r.mocked && <span className="badge mock">{mockText(r)}</span>}
              {r.cache && <span className="badge cache">{cacheText(r)}</span>}
              {r.cancelled && (
                <span className="badge" title="its body is what had arrived by then">
                  the app stopped reading before the body ended
                </span>
              )}
            </div>
          )}
          {r.error && <div className="error call-error">{r.error}</div>}
          <div className="toolbar" role="toolbar" aria-label="actions on this request">
            {!inbound && <CopyMenu r={r} />}
            {!inbound && r.source !== 'grpc' && (
              <>
                <button
                  type="button"
                  className="iconbtn"
                  title={
                    're-issue this request unchanged' + (asIsWarnings.length ? `: ${asIsWarnings.join('; ')}` : '')
                  }
                  disabled={resendingId === r.id}
                  onClick={() => resendAsIs(r.id)}
                >
                  <RotateCw aria-hidden />
                  {resendingId === r.id ? 'sending…' : 'resend'}
                </button>
                <button
                  type="button"
                  className="iconbtn"
                  title="edit method, url, headers or body, then resend"
                  onClick={() => setEditing(true)}
                >
                  <Pencil aria-hidden />
                  edit &amp; resend
                </button>
              </>
            )}
            {!['inbound', 'replay', 'http2', 'grpc'].includes(r.source) && (
              <button
                type="button"
                className="iconbtn"
                title="answer this call with a canned response from now on, starting from the captured one"
                onClick={() => setMocking(true)}
              >
                <FlaskConical aria-hidden />
                mock
              </button>
            )}
            <button
              type="button"
              className="iconbtn end"
              title="download this entry as JSON"
              onClick={() => downloadEntry(r)}
            >
              <Download aria-hidden />
              entry
            </button>
          </div>
          {resendError && <div className="error call-error">resend: {resendError}</div>}
          <div className="tabbar" role="tablist">
            {((inbound ? ['calls', 'request'] : ['response', 'request']) as Tab[]).map((k) => (
              <button
                type="button"
                key={k}
                className={`tab ${shownTab === k ? 'active' : ''}`}
                role="tab"
                aria-selected={shownTab === k}
                onClick={() => {
                  setPicked(k);
                  setOpened({ id: r.id, tab: k });
                }}
              >
                {k === 'response' ? 'Response' : k === 'calls' ? 'Calls' : 'Request'}
              </button>
            ))}
          </div>
          {shownTab === 'calls' ? (
            <div className="section">
              <Waterfall parent={r} tree={tree} onSelect={onOpenCall} />
              <ResponseHeaders r={r} />
            </div>
          ) : inbound ? (
            <>
              <TokensSection tokens={fromHeaders(r.reqTokens)} at={startedAt(r)} title="tokens" />
              <HeadersSection title="request headers" headers={r.reqHeaders} />
            </>
          ) : (
            <>
              {shownTab === 'response' && <GraphqlErrors r={r} />}
              {shownTab === 'response' && <TimingSection r={r} />}
              {shownTab === 'request' && <GraphqlRequest r={r} />}
              {shownTab === 'request' && (
                <TokensSection tokens={fromHeaders(r.reqTokens)} at={startedAt(r)} title="tokens" />
              )}
              <BodySection r={r} kind={shownTab as Kind} />
              {shownTab === 'response' && <ResponseTokens r={r} />}
            </>
          )}
          {mocking && <MockEditor initial={draftFromEntry(r)} onClose={() => setMocking(false)} />}
          {editing && (
            <ResendDialog
              r={r}
              onClose={() => setEditing(false)}
              onResent={(id) => {
                setEditing(false);
                // A submit that settles after the user moved on must not
                // yank the selection to the replay entry.
                if (currentIdRef.current === r.id) onSelectEntry(id);
              }}
            />
          )}
        </div>
      )}
    </div>
    </>
  );
}
