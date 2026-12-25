import { LIMITS_URL } from '../../../src/protocol';
import type { Connection } from '../useRequests';

/** What the list says before the first request: how to get one, and what to check when none comes. */
export function FirstRun({ connection, grouped, onHelp }: { connection: Connection; grouped: boolean; onHelp: () => void }) {
  if (connection === 'lost')
    return (
      <div id="empty" role="status">
        <p className="empty-lead">Not connected to netbridge</p>
        <p>
          Start your app through it, with <code>npx netbridge &lt;your dev command&gt;</code>, and this page picks it up.
        </p>
      </div>
    );
  return (
    <div id="empty" role="status">
      <p className="empty-lead">
        <span className="pending">●</span> Waiting for your server's first request
      </p>
      <ol className="empty-steps">
        <li>Open a page of your app, or call one of its API routes.</li>
        {grouped ? (
          <li>Each request it answers shows up here, with the calls its server made for it underneath.</li>
        ) : (
          <li>
            The calls its server makes for it show up here, and the requests themselves in an <b>Incoming</b> tab next to this one.
          </li>
        )}
      </ol>
      <p className="empty-head">Nothing after a page load?</p>
      <ul className="empty-checks">
        <li>
          The app has to run under netbridge: <code>npx netbridge &lt;your dev command&gt;</code>.
        </li>
        <li>Only the server's calls show here. The browser's own are in its DevTools.</li>
        <li>
          Some languages and HTTP clients{' '}
          <a href={LIMITS_URL} target="_blank" rel="noreferrer">
            don't work yet
          </a>
          .
        </li>
        <li>
          A shell file or Makefile that sets <code>NODE_OPTIONS</code>, <code>PYTHONPATH</code>, <code>RUBYOPT</code>,{' '}
          <code>DOTNET_STARTUP_HOOKS</code>, <code>JAVA_TOOL_OPTIONS</code> or <code>PHP_INI_SCAN_DIR</code> can leave netbridge out. Have it add to the value: <code>NODE_OPTIONS="$NODE_OPTIONS --inspect"</code>,{' '}
          <code>PYTHONPATH="src:$PYTHONPATH"</code>, <code>RUBYOPT="-W0 $RUBYOPT"</code>.
        </li>
      </ul>
      <button type="button" className="linkbtn" onClick={onHelp}>
        Keys and filter syntax (?)
      </button>
    </div>
  );
}

/** Up to this many calls made outside a request (at startup, say) are followed by a line on where the rest go. */
export const FIRST_RUN_ROWS = 50;

/** Under the first rows of the grouped list. A script or a worker never answers a request at all. */
export function OutsideNote() {
  return (
    <p id="outside" role="status">
      These ran outside any request. Open a page or an API route of your app, and its calls show up under it.
    </p>
  );
}

/** Instead of the rows, when the filter leaves none of them. */
export function NothingMatches({
  hidden,
  what,
  elsewhere,
  onClear,
  onElsewhere,
}: {
  hidden: number;
  what: 'call' | 'request';
  /** What the filter finds in the other tab, if it finds something there. */
  elsewhere: string | null;
  onClear: () => void;
  onElsewhere: () => void;
}) {
  return (
    <div id="empty" className="no-match" role="status">
      <p>
        Nothing matches the filter: {hidden} {what}
        {hidden === 1 ? '' : 's'} hidden.
      </p>
      <div className="no-match-actions">
        <button type="button" onClick={onClear}>
          Show all
        </button>
        {elsewhere && (
          <button type="button" onClick={onElsewhere}>
            {elsewhere}
          </button>
        )}
      </div>
    </div>
  );
}
