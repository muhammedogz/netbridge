/** The words of the button that pauses the list, and lets it go on. `waiting`: see useRequests(). */
export function pauseLabel(waiting: number | null): string {
  if (waiting === null) return 'Pause';
  return waiting > 0 ? `Resume, ${waiting} new` : 'Resume';
}

/** Under the rows of a paused list, where new ones would come in. On a phone it has the button, which is in a menu there. */
export function PausedNote({ waiting, onResume }: { waiting: number; onResume: () => void }) {
  return (
    <div className="paused-note">
      <span>Paused: new rows show once you resume.</span>
      <button type="button" className="only-narrow" onClick={onResume}>
        {pauseLabel(waiting)}
      </button>
    </div>
  );
}

/** Instead of the rows, when the list was paused or cleared before anything came in. */
export function PausedEmpty({ waiting, onResume }: { waiting: number; onResume: () => void }) {
  return (
    <div id="empty" className="no-match">
      <p className="empty-lead">Paused</p>
      <p>New rows show once you resume.</p>
      <div className="no-match-actions">
        <button type="button" onClick={onResume}>
          {pauseLabel(waiting)}
        </button>
      </div>
    </div>
  );
}
