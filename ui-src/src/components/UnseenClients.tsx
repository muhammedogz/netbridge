import { useState } from 'react';
import { LIMITS_URL } from '../../../src/protocol';
import { inWords } from '../lib';

/** Says that calls are missing from the list, and whose. Without it an empty list looks like a broken netbridge. */
export function UnseenClients({ clients }: { clients: readonly string[] }) {
  // How many there were when it was closed: a client that is used later brings it back.
  const [closedAt, setClosedAt] = useState(0);
  if (clients.length <= closedAt) return null;
  return (
    <div id="unseen" role="status">
      <span>
        Your app makes calls with <b>{inWords(clients)}</b>. netbridge can't see those yet, so they are missing from the list (
        <a href={LIMITS_URL} target="_blank" rel="noreferrer">
          what it can't see
        </a>
        ).
      </span>
      <button type="button" aria-label="close" onClick={() => setClosedAt(clients.length)}>
        ✕
      </button>
    </div>
  );
}
