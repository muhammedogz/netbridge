import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MockRule } from '../../../src/protocol';
import { copyText, downloadEntry, formatRequestCurl, formatRequestGrpcurl, formatRequestPrompt, isGrpcCall, resendRequest } from '../lib';
import { formatForAgent, formatWithCalls } from '../requestText';
import { hidingTerm } from '../filter';
import { STOPPED } from '../names';
import { type RowAction, hiddenText, mockOf, openCallFor, rowItems } from '../rowMenu';
import type { Tree } from '../tree';
import type { CapturedRequest } from '../types';
import { useMenuKeys } from '../usePopup';
import { CompareDialog } from './CompareDialog';
import { MockEditor, draftFromEntry, saveMock } from './Mocks';
import { ResendDialog } from './ResendDialog';

const MARGIN = 8;

/** The menu at a point of the page, moved to where it fits. */
function Menu({
  x,
  y,
  groups,
  stopped,
  onAction,
  onClose,
}: {
  x: number;
  y: number;
  groups: ReturnType<typeof rowItems>;
  stopped: boolean;
  onAction: (action: RowAction) => void;
  /** `back`: the focus goes back to the list. */
  onClose: (back: boolean) => void;
}) {
  const { ref, onKeyDown } = useMenuKeys(() => onClose(true));
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.left = `${Math.max(MARGIN, Math.min(x, window.innerWidth - el.offsetWidth - MARGIN))}px`;
    el.style.top = `${Math.max(MARGIN, Math.min(y, window.innerHeight - el.offsetHeight - MARGIN))}px`;
  }, [ref, x, y]);

  useEffect(() => {
    const onDown = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) closeRef.current(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current(true);
    };
    const onResize = () => closeRef.current(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('wheel', onDown, { passive: true });
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('wheel', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [ref]);

  return (
    <div
      className="copymenu-pop row-menu"
      role="menu"
      aria-label="actions"
      ref={ref}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {groups.map((group, i) => (
        <Fragment key={group[0].action}>
          {i > 0 && <hr />}
          {group.map(({ action, label, live }) => {
            const off = stopped && live;
            return (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                key={action}
                aria-disabled={off}
                title={off ? STOPPED : undefined}
                onClick={() => off || onAction(action)}
              >
                {label}
              </button>
            );
          })}
        </Fragment>
      ))}
    </div>
  );
}

/** A 500 for every call to this very url, until it is turned off. */
const failing = (r: CapturedRequest) => ({
  enabled: true,
  method: r.method,
  url: r.url,
  exact: true,
  response: { status: 500, headers: { 'content-type': 'application/json' }, body: '{"error":"mocked by netbridge"}' },
});

const NOTE_MS = 3000;
/** With a button to press. */
const UNDO_MS = 8000;

interface Options {
  byId: ReadonlyMap<string, CapturedRequest>;
  requests: readonly CapturedRequest[];
  /** What is open next to the list. */
  shown: CapturedRequest | null;
  tree: Tree;
  mocks: readonly MockRule[];
  grouped: boolean;
  /** Whether there are two tabs: Incoming shows a call in the request that made it. */
  bothTabs: boolean;
  /** netbridge has stopped: nothing can be sent or mocked. */
  stopped: boolean;
  onHide: (r: CapturedRequest, term: string) => void;
  onUnhide: (term: string) => void;
  onOnlyHost: (r: CapturedRequest) => void;
  /** A resend starts: what it returns leads to the replay, unless the user went elsewhere in the meantime. */
  onSend: (of: string) => (id: string) => void;
}

/** The menu of the rows, with the dialogs it opens and a line that says what became of an action. */
export function useRowMenu({ byId, requests, shown, tree, mocks, grouped, bothTabs, stopped, onHide, onUnhide, onOnlyHost, onSend }: Options): {
  /** The entry whose menu is open. */
  menuFor: string | null;
  openMenu: (id: string, x: number, y: number) => void;
  menu: ReactNode;
} {
  const [at, setAt] = useState<{ r: CapturedRequest; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'edit' | 'mock'; r: CapturedRequest } | null>(null);
  const [compared, setCompared] = useState<{ r: CapturedRequest; given: CapturedRequest | null } | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean; hides?: string } | null>(null);
  const byIdRef = useRef(byId);
  byIdRef.current = byId;

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), note.hides ? UNDO_MS : NOTE_MS);
    return () => clearTimeout(t);
  }, [note]);

  const openMenu = useCallback((id: string, x: number, y: number) => {
    const r = byIdRef.current.get(id);
    if (r) setAt({ r, x, y });
  }, []);

  // Not of an entry that is gone: the buffer dropped it, or the list was cleared or started over.
  const open = at && byId.get(at.r.id) === at.r ? at : null;

  const close = (back: boolean) => {
    setAt(null);
    // A dialog that opens now gives the focus back to the list, too.
    if (back) document.getElementById('list')?.focus({ preventScroll: true });
  };

  const said = async (work: Promise<unknown>, done: string) => {
    try {
      await work;
      setNote({ text: done });
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : String(err), bad: true });
    }
  };

  const resend = async (id: string) => {
    const onSent = onSend(id);
    onSent((await resendRequest({ id })).id);
  };

  const run = (r: CapturedRequest, action: RowAction) => {
    const inbound = r.source === 'inbound';
    close(true);
    switch (action) {
      case 'copy': {
        const [text, what] = inbound
          ? [formatWithCalls(r, tree), 'the request and its calls']
          : isGrpcCall(r)
            ? [formatRequestGrpcurl(r), 'as grpcurl']
            : [formatRequestCurl(r), 'as cURL'];
        return said(copyText(text), `Copied ${what}`);
      }
      case 'agent':
        return said(copyText(inbound ? formatForAgent(r, tree) : formatRequestPrompt(r)), 'Copied for an agent');
      case 'resend':
        return said(resend(r.id), 'Sent again');
      case 'mock500':
        return said(saveMock(failing(r)), 'Mock on: the next call to this url gets a 500');
      case 'unmock':
        return said(saveMock({ ...mockOf(r, mocks), enabled: false }), 'Mock off');
      case 'compare':
        return setCompared({ r, given: openCallFor(r, shown) ?? byId.get(r.replayOf ?? '') ?? null });
      case 'edit':
      case 'mock':
        return setDialog({ kind: action, r });
      case 'hide': {
        const term = hidingTerm(r);
        setNote({ text: hiddenText(r, bothTabs), hides: term });
        return onHide(r, term);
      }
      case 'only':
        return onOnlyHost(r);
      case 'download':
        return downloadEntry(r);
    }
  };

  const menu = (
    <>
      {open && (
        <Menu
          key={`${open.r.id} ${open.x} ${open.y}`}
          x={open.x}
          y={open.y}
          groups={rowItems(open.r, mocks, grouped, shown)}
          stopped={stopped}
          onAction={(action) => void run(open.r, action)}
          onClose={close}
        />
      )}
      {compared && <CompareDialog {...compared} requests={requests} onClose={() => setCompared(null)} />}
      {dialog?.kind === 'edit' && <ResendDialog r={dialog.r} onClose={() => setDialog(null)} onSend={onSend} />}
      {dialog?.kind === 'mock' && <MockEditor initial={draftFromEntry(dialog.r)} onClose={() => setDialog(null)} />}
      {/* Always there: a status that comes with its text is not read out. */}
      <div role="status" className={note ? `toast${note.bad ? ' bad' : ''}` : 'sr-only'}>
        {note?.text}
        {note?.hides && ' '}
        {note?.hides && (
          <button
            type="button"
            onClick={() => {
              onUnhide(note.hides ?? '');
              setNote(null);
              document.getElementById('list')?.focus({ preventScroll: true });
            }}
          >
            Undo
          </button>
        )}
      </div>
    </>
  );
  return { menuFor: open?.r.id ?? null, openMenu, menu };
}
