import { AlignLeft, Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import { prettyJson } from '../../../src/json';
import { readableBody, startedAt } from '../../../src/protocol';
import { contentType, cutNote, downloadBody, fmtBytes, fmtWaited, headersText, messageOf, numbersNote } from '../lib';
import type { Message } from '../lib';
import { counted } from '../names';
import { failureText, headersLabel, isHandful, noBodyText, piecesText, queryParams, receivedText, tokenTitle } from '../paneText';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { CopyIcon } from './CopyButton';
import { Fold, Pairs } from './Fold';
import { GraphqlErrors, Operations, useOperations } from './Graphql';
import { JsonView } from './JsonView';
import { PiecesStrip, SseBody, parseSse } from './Stream';
import { TokenFolds, fromHeaders, tokensInBody } from './Tokens';

type Kind = 'request' | 'response';

/** Characters of a body to draw: longer text freezes the page, and nobody reads base64. */
const DRAWN = { utf8: 1_000_000, base64: 4096 };
/** Longest JSON text drawn as a tree; past it, the plain text is quicker. */
const TREE_CHARS = 8_000_000;

type View = 'tree' | 'events' | 'image' | 'text';

interface Body extends Message {
  /** The body to read and to copy: JSON is indented, protobuf is JSON. */
  text: string;
  binary: boolean;
  /** How it is best shown. All but text can be switched to that. */
  view: View;
}

function bodyOf(m: Message, kind: Kind): Body {
  const readable = readableBody(m);
  const pretty = readable === undefined ? null : prettyJson(readable, m.truncated);
  const text = pretty ?? readable ?? m.body ?? '';
  const type = contentType(m.headers);
  const view: View =
    type.startsWith('image/') && !m.truncated
      ? 'image'
      : kind === 'response' && readable !== undefined && type === 'text/event-stream' && parseSse(readable).length > 0
        ? 'events'
        : pretty !== null && pretty.length <= TREE_CHARS
          ? 'tree'
          : 'text';
  return { ...m, text, binary: readable === undefined, view };
}

function useBody(r: CapturedRequest, kind: Kind): Body {
  const m = messageOf(r, kind);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `m` is made anew each time; these are what is read of it
  return useMemo(() => bodyOf(m, kind), [m.body, m.encoding, m.truncated, m.size, m.headers?.['content-type']]);
}

function BodyImage({ b }: { b: Body }) {
  const type = contentType(b.headers);
  const data = b.encoding === 'base64' ? `;base64,${b.body}` : `,${encodeURIComponent(b.body ?? '')}`;
  return <img className="body-image" src={`data:${type}${data}`} alt={`the body, ${type}`} />;
}

function PlainText({ b }: { b: Body }) {
  const drawn = b.text.slice(0, DRAWN[b.binary ? 'base64' : 'utf8']);
  const short = drawn.length < b.text.length;
  return (
    <>
      <pre>
        {drawn}
        {short && '…'}
      </pre>
      {short && <p className="none">Only the beginning is drawn here: copy and download have all of it.</p>}
    </>
  );
}

/** What to know about a body before reading it. */
function BodyNotes({ b }: { b: Body }) {
  const numbers = numbersNote(b);
  return (
    <>
      {b.binary && b.view === 'text' && <p className="none">Binary, {fmtBytes(b.size)}, here as base64.</p>}
      {numbers && <p className="none">Protobuf: {numbers}.</p>}
      {b.truncated && (
        <p className="none">
          Cut at capture: {cutNote(b)}. <code>NETBRIDGE_BODY_LIMIT</code> sets how much is kept.
        </p>
      )}
    </>
  );
}

function BodyView({ b, view }: { b: Body; view: View }) {
  return (
    <>
      <BodyNotes b={b} />
      {view === 'image' ? (
        <BodyImage b={b} />
      ) : view === 'events' ? (
        <SseBody text={b.text} />
      ) : view === 'tree' ? (
        <JsonView key={b.text.length} pretty={b.text} truncated={b.truncated} />
      ) : (
        <PlainText b={b} />
      )}
    </>
  );
}

/** The title of a side, and what can be done with its body. */
function SideHead({
  r,
  kind,
  b,
  asText,
  onAsText,
}: {
  r: CapturedRequest;
  kind: Kind;
  b: Body;
  asText: boolean;
  onAsText: () => void;
}) {
  const timing = kind === 'response' ? receivedText(r) : '';
  return (
    <div className="side-head">
      <h3>{kind === 'response' ? 'Received' : 'Sent'}</h3>
      {b.body && (
        <>
          <CopyIcon text={b.text} name={`copy the ${kind} body`} />
          <button
            type="button"
            className="quiet icon"
            title={`download the ${kind} body`}
            aria-label={`download the ${kind} body`}
            onClick={() => downloadBody(r, kind)}
          >
            <Download aria-hidden />
          </button>
          {b.view !== 'text' && (
            <button
              type="button"
              className="quiet icon"
              aria-pressed={asText}
              title="plain text, for selecting and the browser's find"
              aria-label={`the ${kind} body as plain text`}
              onClick={onAsText}
            >
              <AlignLeft aria-hidden />
            </button>
          )}
        </>
      )}
      {timing && (
        <small title="until the response headers were in, then until the body was; the size of the body">{timing}</small>
      )}
    </div>
  );
}

function HeaderFold({ headers, word, keep }: { headers?: Record<string, string>; word?: string; keep: string }) {
  const label = headersLabel(headers, word);
  return label ? (
    <Fold label={label} keep={keep} action={<CopyIcon text={headersText(headers)} name={`copy the ${word ?? 'header'}s`} />}>
      <Pairs of={Object.entries(headers ?? {})} />
    </Fold>
  ) : null;
}

/** The headers of both sides of a request that the app received, which has no bodies to stand above. */
export function InboundHeaders({ r }: { r: CapturedRequest }) {
  return (
    <>
      <HeaderFold headers={r.resHeaders} word="response header" keep="response-headers" />
      <HeaderFold headers={r.resTrailers} word="response trailer" keep="trailers" />
      <HeaderFold headers={r.reqHeaders} word="request header" keep="request-headers" />
    </>
  );
}

function QueryFold({ params, open }: { params: [string, string][]; open: boolean }) {
  if (params.length === 0) return null;
  const text = () => params.map(([name, value]) => `${name}=${value}`).join('\n');
  return (
    <Fold label={counted(params.length, 'query parameter')} open={open} action={<CopyIcon text={text} name="copy the query parameters" />}>
      <Pairs of={params} />
    </Fold>
  );
}

export function Sent({ r }: { r: CapturedRequest }) {
  const b = useBody(r, 'request');
  const [asText, setAsText] = useState(false);
  const at = startedAt(r);
  const tokens = fromHeaders(r.reqTokens);
  const bad = tokens.filter((t) => tokenTitle(t, at).bad);
  const operations = useOperations(r);
  const gql = operations.length > 0;
  const params = queryParams(r);
  const noBody = noBodyText(r, 'request');
  const isQuery = contentType(r.reqHeaders) === 'application/graphql';
  return (
    <section className={`side sent${b.body || tokens.length > 0 || params.length > 0 || gql ? '' : ' thin'}`}>
      <SideHead r={r} kind="request" b={b} asText={asText} onAsText={() => setAsText(!asText)} />
      <TokenFolds tokens={bad} at={at} />
      <HeaderFold headers={r.reqHeaders} keep="request-headers" />
      <TokenFolds tokens={tokens.filter((t) => !bad.includes(t))} at={at} />
      {/* Of a GraphQL call, the parts of the query are below. */}
      <QueryFold params={params} open={!gql && isHandful(params)} />
      {gql && !asText && <Operations of={operations} />}
      {!b.body ? (
        gql || (params.length > 0 && noBody === 'No body.') ? null : <p className="none">{noBody}</p>
      ) : gql && !asText && !isQuery ? (
        <Fold label="JSON as sent">
          <BodyView b={b} view={b.view} />
        </Fold>
      ) : (
        <BodyView b={b} view={asText ? 'text' : b.view} />
      )}
    </section>
  );
}

/** Why there is no whole response, or what a gRPC server said was wrong. */
function Broken({ r }: { r: CapturedRequest }) {
  const why = failureText(r);
  return why ? <pre className="bad">{why}</pre> : null;
}

/** How long a call has been running, for as long as it does. */
function Waiting({ r }: { r: CapturedRequest }) {
  const now = useNow(true);
  return (
    <p className="none">
      {noBodyText(r, 'response')} <span className="pending">{fmtWaited(now - startedAt(r))} so far</span>
    </p>
  );
}

function Redirects({ r }: { r: CapturedRequest }) {
  if (!r.hops || r.hops.length < 2) return null;
  return (
    <Fold label={`${counted(r.hops.length - 1, 'redirect')} followed`} keep="redirects">
      <ol className="hops">
        {r.hops.map((h, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the hops of one call never reorder
          <li key={i}>
            <span className="dim">{h.status ?? '…'}</span> {h.method} {h.url}
          </li>
        ))}
      </ol>
    </Fold>
  );
}

export function Received({ r }: { r: CapturedRequest }) {
  const b = useBody(r, 'response');
  const [asText, setAsText] = useState(false);
  // Found once per body: it is parsed for that.
  const tokens = useMemo(() => tokensInBody(r.resBody, r.resBodyEncoding), [r.resBody, r.resBodyEncoding]);
  const pieces = piecesText(r);
  const streams = b.view === 'events' || r.source === 'grpc' || contentType(r.resHeaders) === 'text/event-stream';
  return (
    <section className="side received">
      <SideHead r={r} kind="response" b={b} asText={asText} onAsText={() => setAsText(!asText)} />
      <Broken r={r} />
      <GraphqlErrors r={r} />
      {r.cancelled && <p className="none">The app stopped reading before the body ended: this is what had arrived.</p>}
      <HeaderFold headers={r.resHeaders} keep="response-headers" />
      <HeaderFold headers={r.resTrailers} word="trailer" keep="trailers" />
      <Redirects r={r} />
      {pieces && (
        <Fold label={pieces} open={streams}>
          <PiecesStrip r={r} />
        </Fold>
      )}
      <TokenFolds tokens={tokens} at={startedAt(r)} />
      {b.body ? (
        <BodyView b={b} view={asText ? 'text' : b.view} />
      ) : r.state === 'pending' ? (
        <Waiting r={r} />
      ) : (
        <p className="none">{noBodyText(r, 'response')}</p>
      )}
    </section>
  );
}
