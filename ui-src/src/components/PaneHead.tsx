import { ArrowLeft, Ellipsis, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { codePlace, hasRedacted, startedAt, statusName } from '../../../src/protocol';
import { callsOf } from '../findings';
import { fmtMs, fmtWaited, pathOf, timingTitle } from '../lib';
import { STOPPED, counted, pathAndHost, times } from '../names';
import { outcome, positionText } from '../paneText';
import { canResend } from '../rowMenu';
import { KIND_TITLE } from '../rowText';
import { type Tree, madeAt, placesOfAll } from '../tree';
import type { CapturedRequest } from '../types';
import { useNow } from '../useNow';
import { usePopup } from '../usePopup';
import { CalledFrom } from './CodePlace';
import { useCopied } from './CopyButton';
import { PaneMenu, mainCopy } from './CopyMenu';

/** A path that breaks behind a `/`, `?` or `&`, and within a word only when one is longer than the line. */
function Breakable({ text }: { text: string }) {
  return text.split(/(?<=[/?&])/).map((part, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one path never reorder
    <span key={i}>
      {part}
      <wbr />
    </span>
  ));
}

export interface HeadProps {
  r: CapturedRequest;
  parent: CapturedRequest | null;
  original: CapturedRequest | null;
  tree: Tree;
  inside: boolean;
  /** netbridge has stopped: nothing can be sent or mocked. */
  stopped: boolean;
  /** Whether a resend of this entry is on its way. */
  resending: boolean;
  onResend: () => void;
  onEdit: () => void;
  onMock: () => void;
  /** The call that this one, which failed, is best held against. */
  good?: CapturedRequest;
  onCompare: () => void;
  onClose: () => void;
  onOpenRequest: (id: string) => void;
  onSelectEntry: (id: string) => void;
}

/** What a resend leaves out. */
function resendNotes(r: CapturedRequest): string {
  return [
    r.reqBodyTruncated && 'the body was cut at capture',
    hasRedacted(r.reqHeaders) && 'hidden header values are left out',
  ]
    .filter(Boolean)
    .join('; ');
}

function Actions({ r, tree, stopped, resending, onResend, onEdit, onMock, onCompare }: HeadProps) {
  const { open, setOpen, rootRef, buttonRef } = usePopup();
  const [copied, copy] = useCopied();
  const main = mainCopy(r);
  const notes = resendNotes(r);
  return (
    <>
      <button type="button" className={`quiet${copied ? ' flash' : ''}`} title={main.label} onClick={() => copy(main.build(r, tree))}>
        {copied ? 'Copied' : 'Copy'}
      </button>
      {canResend(r) && (
        <button
          type="button"
          className="quiet"
          title={stopped ? STOPPED : `send this call again, unchanged${notes && `: ${notes}`}`}
          aria-disabled={stopped}
          disabled={resending}
          onClick={() => stopped || onResend()}
        >
          {resending ? 'Sending…' : 'Resend'}
        </button>
      )}
      <div className="pane-more" ref={rootRef}>
        <button
          ref={buttonRef}
          type="button"
          className="quiet icon"
          title="more"
          aria-label="more"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Ellipsis aria-hidden />
        </button>
        {open && (
          <PaneMenu
            r={r}
            tree={tree}
            stopped={stopped}
            onCopy={copy}
            onEdit={onEdit}
            onMock={onMock}
            onCompare={onCompare}
            onClose={() => {
              // A dialog that opens next gives the focus back to what has it now.
              buttonRef.current?.focus();
              setOpen(false);
            }}
          />
        )}
      </div>
    </>
  );
}

/** The request a call was made for, or what stands in its place. */
function Origin({ r, parent, original, tree, inside, onOpenRequest, onSelectEntry }: HeadProps) {
  if (r.replayOf) {
    return original ? (
      <button type="button" className="quiet link" onClick={() => onSelectEntry(original.id)}>
        replay of {original.method} {pathOf(original.url)}
      </button>
    ) : (
      <span>replay of a call no longer in the list</span>
    );
  }
  if (parent) {
    const at = positionText(r, callsOf(parent, tree));
    return (
      <button type="button" className="quiet link" onClick={() => onOpenRequest(parent.id)}>
        {inside ? '‹' : 'in'} {parent.method} {pathOf(parent.url)}
        {at && `, ${at}`}
      </button>
    );
  }
  if (r.source === 'inbound') return null;
  if (r.parentId) return <span>in a request no longer in the list</span>;
  return <span title="made outside of any request: at startup, on a timer, in a job">background</span>;
}

/** What an entry is, on top of the pane: the call, what to do with it, and a line of facts. */
export function PaneHead({ children, ...props }: HeadProps & { children?: ReactNode }) {
  const { r, tree, inside, good, onCompare, onClose } = props;
  const [stackOpen, setStackOpen] = useState(false);
  const now = useNow(r.state === 'pending');
  const { path, host } = pathAndHost(r.url);
  const { code, text, tone } = outcome(r);
  const line = madeAt(r, tree);
  const same = tree.repeats.get(r.id);
  const started = `${new Date(startedAt(r)).toLocaleDateString()}, ${timingTitle(r)}`;

  return (
    <div className="pane-head">
      <div className="pane-title">
        <button type="button" className="quiet pane-back" onClick={onClose}>
          <ArrowLeft aria-hidden /> {inside ? 'request' : 'list'}
        </button>
        <h2 title={r.url}>
          <span className={`method ${r.method}`}>{r.method}</span>
          <strong>
            <Breakable text={path} />
          </strong>
          <span className="dim">{r.source === 'inbound' ? '' : host}</span>
        </h2>
        <div className="pane-actions">
          <Actions {...props} />
          <button
            type="button"
            className="quiet icon pane-close"
            title={inside ? 'back to the request (Esc)' : 'close (Esc)'}
            aria-label={inside ? 'back to the request' : 'close'}
            onClick={onClose}
          >
            <X aria-hidden />
          </button>
        </div>
      </div>
      <div className="pane-facts">
        <span>
          <span className={`code ${tone}`}>{code}</span> {text}
        </span>
        <span title={started}>
          {r.durationMs != null ? fmtMs(r.durationMs) : r.state === 'pending' ? `${fmtWaited(now - startedAt(r))} so far` : ''}
        </span>
        {r.kind && !r.serverAction && <span title={KIND_TITLE[r.kind]}>{r.kind}</span>}
        {r.serverAction && (
          <span title={`action id ${r.serverAction.id}`}>
            server action <code>{r.serverAction.name ?? `${r.serverAction.id.slice(0, 10)}…`}</code>
            {r.serverAction.file && ` in ${r.serverAction.file}`}
          </span>
        )}
        {r.stack && line && (
          <button
            type="button"
            className="quiet place"
            aria-expanded={stackOpen}
            title="the line of code that made this call: show the way to it"
            onClick={() => setStackOpen(!stackOpen)}
          >
            {codePlace(line)}
          </button>
        )}
        <Origin {...props} />
        {same && (
          <span title={['same method, url and body, for the same request', ...placesOfAll(same, tree)].join('\n')}>
            called {times(same.length)}
          </span>
        )}
        {r.hops && r.hops.length > 1 && <span>{counted(r.hops.length - 1, 'redirect')}</span>}
        {good && (
          <button type="button" className="quiet link" title={`what differs from the one that got a ${statusName(good)}, ${timingTitle(good)}`} onClick={onCompare}>
            compare with one that went well
          </button>
        )}
      </div>
      {stackOpen && r.stack && <CalledFrom stack={r.stack} />}
      {children}
    </div>
  );
}
