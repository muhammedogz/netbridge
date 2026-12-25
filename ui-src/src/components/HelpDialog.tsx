import { Modal } from './Modal';

const KEYS: [string, string][] = [
  ['/', 'go to the filter'],
  ['↑ ↓  or  k j', 'move through the list with the pane following; in a call opened from its request, through the calls of that request. With the focus in the pane, ↑ ↓ scroll it'],
  ['n', 'the next one that failed, and after the last the first again'],
  ['Enter', 'into the pane of the selected row, to scroll it or Tab to its buttons'],
  ['Esc', 'leave the filter, close a menu, a dialog or what is open; from a call opened in its request, back to the request'],
  ['m', 'the menu of what is open, as a right click on its row opens it: copy, resend, mock, hide'],
  ['p', 'pause the list, and go on'],
  ['?', 'this help'],
];

const FILTER: [string, string][] = [
  ['timeout', 'words: every one has to match the url, method, status, error, headers or bodies'],
  ['-health', 'a leading minus hides what the word matches'],
  ['status:5xx', 'one attribute: url: host: path: method: status: source: from: op: kind:'],
  ['status:not_found', 'how a gRPC call ended, by the name of its code; status:404 finds it too'],
  ['host:=localhost:80', 'with "=", the whole attribute and not a part of it; a path with any query'],
  ['from:lib/user.ts:12', 'made from this code: a file, a line of it, or a function'],
  ['op:GetUser', 'a GraphQL operation'],
  ['kind:page', 'what an inbound request was: page, navigation, prefetch, action or api'],
];

/** Keys and filter syntax, in one place: before this, they hid in a tooltip. */
export function HelpDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal label="keys and filter syntax" className="help-modal" onClose={onClose}>
      <h2>Keys and filter syntax</h2>
      <h3>Keys</h3>
      <dl className="help-list">
        {KEYS.map(([k, what]) => (
          <div key={k}>
            <dt>
              <kbd>{k}</kbd>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
      <h3>Filter</h3>
      <dl className="help-list">
        {FILTER.map(([k, what]) => (
          <div key={k}>
            <dt>
              <code>{k}</code>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
      <p className="agent-note">
        Together: <code>-host:localhost:4318 method:post status:5xx</code>. <b>Filters</b> next to the box adds status,
        method, source and time on top.
      </p>
      <div className="modal-actions">
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
