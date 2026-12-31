import { type ButtonHTMLAttributes, type ReactNode, useState } from 'react';
import { STOPPED } from '../names';
import type { CapturedRequest } from '../types';
import {
  downloadEntry,
  formatRequestCurl,
  formatRequestFetch,
  formatRequestGrpcurl,
  formatRequestJSON,
  formatRequestMarkdown,
  formatRequestPrompt,
  formatRequestPython,
  isGrpcCall,
} from '../lib';
import { formatForAgent, formatWithCalls } from '../requestText';
import { canMock, canResend } from '../rowMenu';
import { formatMswHandler, formatNock } from '../testcode';
import type { Tree } from '../tree';
import { useMenuKeys } from '../usePopup';

interface CopyItem {
  label: string;
  hint?: string;
  build: (r: CapturedRequest, tree: Tree) => string;
}

const URL_ITEM: CopyItem = { label: 'Copy url', build: (r) => r.url };

const CALL_ITEMS: CopyItem[] = [{ label: 'Copy for agent', hint: 'with a task', build: (r) => formatRequestPrompt(r) }, URL_ITEM];

const INBOUND_ITEMS: CopyItem[] = [
  { label: 'Copy for agent', hint: 'with a task', build: (r, tree) => formatForAgent(r, tree) },
  URL_ITEM,
];

/** Behind "Copy as…". */
const FORMATS: CopyItem[] = [
  { label: 'Markdown', build: (r) => formatRequestMarkdown(r, false) },
  { label: 'Markdown', hint: 'with headers', build: (r) => formatRequestMarkdown(r, true) },
  { label: 'JSON', build: (r) => formatRequestJSON(r, false) },
  { label: 'JSON', hint: 'with headers', build: (r) => formatRequestJSON(r, true) },
];

const HTTP_FORMATS: CopyItem[] = [
  { label: 'fetch', hint: 'JavaScript', build: (r) => formatRequestFetch(r) },
  { label: 'requests', hint: 'Python', build: (r) => formatRequestPython(r) },
  { label: 'MSW handler', hint: 'test mock', build: (r) => formatMswHandler(r) },
  { label: 'nock', hint: 'test mock', build: (r) => formatNock(r) },
];

/** What the Copy button copies, and what it says about that. */
export function mainCopy(r: CapturedRequest): CopyItem {
  if (r.source === 'inbound') return { label: 'copy this request with its calls', build: formatWithCalls };
  if (isGrpcCall(r)) return { label: 'copy as grpcurl', build: (c) => formatRequestGrpcurl(c) };
  return { label: 'copy as cURL', build: (c) => formatRequestCurl(c) };
}

interface MenuProps {
  r: CapturedRequest;
  tree: Tree;
  /** netbridge has stopped: nothing can be sent or mocked. */
  stopped: boolean;
  onCopy: (text: string) => void;
  onEdit: () => void;
  onMock: () => void;
  onCompare: () => void;
  onClose: () => void;
}

/** What the ⋯ of an open entry has. The formats to copy it in take the place of the rest. */
export function PaneMenu(props: MenuProps) {
  const [formats, setFormats] = useState<'shown' | 'left' | null>(null);
  return formats === 'shown' ? (
    <Formats {...props} onBack={() => setFormats('left')} />
  ) : (
    <Main {...props} back={formats === 'left'} onFormats={() => setFormats('shown')} />
  );
}

function Item({ hint = '', off, children, ...rest }: { hint?: string; off?: string | false; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" role="menuitem" tabIndex={-1} title={off || undefined} aria-disabled={off ? true : undefined} {...rest} onClick={off ? undefined : rest.onClick}>
      {children} <small>{hint}</small>
    </button>
  );
}

const POP = 'copymenu-pop right more-pop pane-pop';

/** `back`: the formats were open, and the focus returns to what opened them. */
function Main({ r, tree, stopped, back, onCopy, onEdit, onMock, onCompare, onFormats, onClose }: MenuProps & { back: boolean; onFormats: () => void }) {
  const { ref, onKeyDown } = useMenuKeys(onClose);
  const off = stopped && STOPPED;
  const then = (run: () => void) => () => {
    onClose();
    run();
  };
  return (
    <div
      className={POP}
      role="menu"
      aria-label="more"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' && e.target instanceof Element && e.target.ariaHasPopup) onFormats();
        else onKeyDown(e);
      }}
    >
      {canResend(r) && (
        <Item off={off} onClick={then(onEdit)}>
          Edit and resend…
        </Item>
      )}
      {canMock(r) && (
        <Item off={off} onClick={then(onMock)}>
          Mock this call…
        </Item>
      )}
      {r.source !== 'inbound' && <Item onClick={then(onCompare)}>Compare…</Item>}
      {r.source !== 'inbound' && <hr />}
      {(r.source === 'inbound' ? INBOUND_ITEMS : CALL_ITEMS).map(({ label, hint, build }) => (
        <Item key={label} hint={hint} onClick={then(() => onCopy(build(r, tree)))}>
          {label}
        </Item>
      ))}
      {r.source !== 'inbound' && (
        <Item hint="▸" aria-haspopup="menu" data-first={back || undefined} onClick={onFormats}>
          Copy as…
        </Item>
      )}
      <hr />
      <Item hint="JSON" onClick={then(() => downloadEntry(r))}>
        Download
      </Item>
    </div>
  );
}

function Formats({ r, tree, onCopy, onBack, onClose }: MenuProps & { onBack: () => void }) {
  const { ref, onKeyDown } = useMenuKeys(onClose);
  return (
    <div
      className={POP}
      role="menu"
      aria-label="copy as"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onBack();
        else onKeyDown(e);
      }}
    >
      <Item aria-label="back" onClick={onBack}>
        ‹ Copy as
      </Item>
      <hr />
      {[...FORMATS, ...(isGrpcCall(r) ? [] : HTTP_FORMATS)].map(({ label, hint, build }, i) => (
        <Item
          key={label + hint}
          hint={hint}
          data-first={i === 0 || undefined}
          onClick={() => {
            onClose();
            onCopy(build(r, tree));
          }}
        >
          {label}
        </Item>
      ))}
    </div>
  );
}
