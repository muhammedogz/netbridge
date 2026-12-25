import { useLayoutEffect, useRef, useState } from 'react';
import { cacheText } from '../../../src/protocol';
import type { MockRule } from '../../../src/protocol';
import { isFailed } from '../filter';
import { resendRequest } from '../lib';
import { originText, sentence } from '../paneText';
import type { Tree } from '../tree';
import type { CapturedRequest } from '../types';
import { MockNote } from './MockNote';
import { type Draft, MockEditor, draftFromEntry } from './Mocks';
import { PaneHead } from './PaneHead';
import { RequestPane } from './RequestPane';
import { ResendDialog } from './ResendDialog';
import { Resizer } from './Resizer';
import { Received, Sent } from './Side';

interface Props {
  r: CapturedRequest;
  /** The inbound request `r` was made for, when it is still in the buffer. */
  parent: CapturedRequest | null;
  /** The request `r` replays, when it is still in the buffer. */
  original: CapturedRequest | null;
  tree: Tree;
  /** The call was opened from within its request, and closing it leads back there. */
  inside: boolean;
  onClose: () => void;
  /** Show a request, or go back to it when `inside`. */
  onOpenRequest: (id: string) => void;
  /** Open a call of the request on screen. */
  onOpenCall: (id: string) => void;
  /** Go to any other entry: a replay, or its original. */
  onSelectEntry: (id: string) => void;
}

/** A dialog that belongs to an entry; it closes when another one is opened. */
type Dialog = { of: string } & ({ kind: 'resend' } | { kind: 'mock'; initial: Draft | MockRule });

export function DetailPane({ r, ...props }: Omit<Props, 'r'> & { r: CapturedRequest | null }) {
  return r && <OpenEntry r={r} {...props} />;
}

function OpenEntry(props: Props) {
  const { r, tree, onOpenCall, onSelectEntry } = props;
  const paneRef = useRef<HTMLDivElement>(null);
  const [asked, setDialog] = useState<Dialog | null>(null);
  const dialog = asked?.of === r.id ? asked : null;
  // By id: a resend that is under way, or failed, stays with its own entry.
  const [resending, setResending] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<{ id: string; error: string } | null>(null);
  const currentRef = useRef(r.id);
  currentRef.current = r.id;

  const shownRef = useRef(r.id);
  useLayoutEffect(() => {
    if (shownRef.current === r.id) return;
    shownRef.current = r.id;
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = 0;
    // The button that led here is gone with what was open before.
    if (document.activeElement === document.body) pane.focus({ preventScroll: true });
  }, [r.id]);

  // It leads to the new entry, unless the user went elsewhere in the meantime.
  const resend = async () => {
    const { id } = r;
    setResending((all) => new Set(all).add(id));
    setFailed(null);
    try {
      const entry = await resendRequest({ id });
      if (currentRef.current === id) onSelectEntry(entry.id);
    } catch (err) {
      setFailed({ id, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setResending((all) => new Set([...all].filter((other) => other !== id)));
    }
  };

  return (
    <>
      <Resizer />
      <div id="detail" className="open" ref={paneRef} tabIndex={-1}>
        {/* A new key for each entry: what was opened in one is shut in the next. */}
        <div key={r.id}>
          <PaneHead
            {...props}
            resending={resending.has(r.id)}
            onResend={resend}
            onEdit={() => setDialog({ of: r.id, kind: 'resend' })}
            onMock={() => setDialog({ of: r.id, kind: 'mock', initial: draftFromEntry(r) })}
          >
            {failed?.id === r.id && (
              <p className="pane-note bad" role="alert">
                Resend: {failed.error}
              </p>
            )}
          </PaneHead>
          <MockNote r={r} onRule={(rule) => setDialog({ of: r.id, kind: 'mock', initial: rule })} />
          {r.cache && <p className="pane-note">{sentence(cacheText(r))}</p>}
          {r.source === 'inbound' ? (
            <RequestPane r={r} tree={tree} onOpenCall={onOpenCall} />
          ) : (
            <div className={`sides${isFailed(r) ? ' failed' : ''}`}>
              <Sent r={r} />
              <Received r={r} />
            </div>
          )}
          <p className="origin" title="what made it, and the process it ran in">
            {originText(r)}
          </p>
        </div>
      </div>
      {dialog?.kind === 'mock' && <MockEditor initial={dialog.initial} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'resend' && (
        <ResendDialog
          r={r}
          onClose={() => setDialog(null)}
          onResent={(id) => {
            setDialog(null);
            if (currentRef.current === r.id) onSelectEntry(id);
          }}
        />
      )}
    </>
  );
}
