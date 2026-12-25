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
import { formatMswHandler, formatNock } from '../testcode';
import type { Tree } from '../tree';
import { useMenuKeys } from '../usePopup';

interface CopyItem {
  label: string;
  hint?: string;
  build: (r: CapturedRequest, tree: Tree) => string;
}

const URL_ITEM: CopyItem = { label: 'Copy url', build: (r) => r.url };

const CALL_ITEMS: CopyItem[] = [
  { label: 'Copy for agent', hint: 'with a task', build: (r) => formatRequestPrompt(r) },
  URL_ITEM,
  { label: 'Copy as Markdown', build: (r) => formatRequestMarkdown(r, false) },
  { label: 'Copy as Markdown', hint: 'with headers', build: (r) => formatRequestMarkdown(r, true) },
  { label: 'Copy as JSON', build: (r) => formatRequestJSON(r, false) },
  { label: 'Copy as JSON', hint: 'with headers', build: (r) => formatRequestJSON(r, true) },
];

const HTTP_ITEMS: CopyItem[] = [
  { label: 'Copy as fetch', hint: 'JavaScript', build: (r) => formatRequestFetch(r) },
  { label: 'Copy as requests', hint: 'Python', build: (r) => formatRequestPython(r) },
  { label: 'Copy as MSW handler', hint: 'test mock', build: (r) => formatMswHandler(r) },
  { label: 'Copy as nock', hint: 'test mock', build: (r) => formatNock(r) },
];

const INBOUND_ITEMS: CopyItem[] = [
  { label: 'Copy for agent', hint: 'with a task', build: (r, tree) => formatForAgent(r, tree) },
  URL_ITEM,
];

/** What the Copy button copies, and what it says about that. */
export function mainCopy(r: CapturedRequest): CopyItem {
  if (r.source === 'inbound') return { label: 'copy this request with its calls', build: formatWithCalls };
  if (isGrpcCall(r)) return { label: 'copy as grpcurl', build: (c) => formatRequestGrpcurl(c) };
  return { label: 'copy as cURL', build: (c) => formatRequestCurl(c) };
}

const canResend = (r: CapturedRequest) => r.source !== 'inbound' && r.source !== 'grpc';
const canMock = (r: CapturedRequest) => !['inbound', 'replay', 'http2', 'grpc'].includes(r.source);
export { canResend };

/** What the ⋯ of an open entry has. */
export function PaneMenu({
  r,
  tree,
  onCopy,
  onEdit,
  onMock,
  onClose,
}: {
  r: CapturedRequest;
  tree: Tree;
  onCopy: (text: string) => void;
  onEdit: () => void;
  onMock: () => void;
  onClose: () => void;
}) {
  const { ref, onKeyDown } = useMenuKeys(onClose);
  const item = (label: string, run: () => void, hint = '') => (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      key={label + hint}
      onClick={() => {
        onClose();
        run();
      }}
    >
      {label} <small>{hint}</small>
    </button>
  );
  const copies = r.source === 'inbound' ? INBOUND_ITEMS : [...CALL_ITEMS, ...(isGrpcCall(r) ? [] : HTTP_ITEMS)];

  return (
    <div className="copymenu-pop right more-pop pane-pop" role="menu" aria-label="more" ref={ref} onKeyDown={onKeyDown}>
      {canResend(r) && item('Edit and resend…', onEdit)}
      {canMock(r) && item('Mock this call…', onMock)}
      {canResend(r) && <hr />}
      {copies.map(({ label, hint, build }) => item(label, () => onCopy(build(r, tree)), hint))}
      <hr />
      {item('Download', () => downloadEntry(r), 'JSON')}
    </div>
  );
}
