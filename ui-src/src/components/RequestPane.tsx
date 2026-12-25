import { startedAt } from '../../../src/protocol';
import { explain, failedAlone, failedCalls, findings } from '../findings';
import { counted } from '../names';
import { formatForAgent } from '../requestText';
import type { Tree } from '../tree';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { CopyButton } from './CopyButton';
import { InboundHeaders } from './Side';
import { TokenFolds, fromHeaders } from './Tokens';
import { Waterfall } from './Waterfall';

/** Text with what is in backticks as code. */
function WithCode({ text }: { text: string }) {
  // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text never reorder
  return text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

/** The calls of a request that the app received: what stands out, then each on the time axis. */
export function RequestPane({
  r,
  tree,
  came,
  open,
  onOpen,
  onOpenCall,
}: {
  r: CapturedRequest;
  tree: Tree;
  /** The call that led here, if one did. */
  came: string | null;
  /** The kind of the finding that is explained. */
  open: string | null;
  onOpen: (kind: string | null) => void;
  onOpenCall: (id: string) => void;
}) {
  const calls = tree.children.get(r.id) ?? [];
  const now = useNow(open === 'sequence' && calls.some((c) => c.state === 'pending'));
  const cached = calls.filter((c) => c.cache).length;
  const found = [failedCalls(r, tree), ...findings(r, tree)].filter((f) => f !== null);
  const shown = found.find((f) => f.kind === open);
  const alone = failedAlone(r, tree);

  return (
    <>
      <div className="request-facts">
        <span>{counted(calls.length, 'call')}</span>
        {cached > 0 && (
          <span title="answered by Next.js without a request: from its cache, or with the response to an equal call">{cached} cached</span>
        )}
        {found.map((f) => (
          <button
            type="button"
            key={f.kind}
            className={`quiet finding${f.kind === 'failed' ? ' bad' : ''}`}
            aria-expanded={f === shown}
            onClick={() => onOpen(f === shown ? null : f.kind)}
          >
            {f.text}
          </button>
        ))}
        {alone && <span className="bad">{alone}</span>}
      </div>
      {shown && (
        <p className="why">
          <WithCode text={explain(shown, tree, now)} />{' '}
          <CopyButton className="quiet link" text={() => formatForAgent(r, tree, shown)} label="Copy for agent" />
        </p>
      )}
      <h3 className="sr-only">Calls</h3>
      <Waterfall parent={r} tree={tree} came={came} onSelect={onOpenCall} marked={shown && shown.kind !== 'sequence' ? shown.calls : undefined} />
      <div className="side">
        {r.error && <pre className="bad">{r.error}</pre>}
        <TokenFolds tokens={fromHeaders(r.reqTokens)} at={startedAt(r)} />
        <InboundHeaders r={r} />
      </div>
    </>
  );
}
