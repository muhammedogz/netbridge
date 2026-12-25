/**
 * Where the request list stands when its rows change: what the user is looking
 * at stays where it is, although rows come and go around it.
 */

/** Row height in px; every row is one line (see `tbody tr` in styles.css). */
export const ROW_HEIGHT = 24;

/** The rows in view, and how far the first one is scrolled out of it. */
export interface InView {
  ids: readonly string[];
  offset: number;
}

/**
 * The scroll position that leaves a row where it was: `reading` if it was in
 * view, or else the first one there that is still in the list. Undefined when
 * none of them is.
 */
export function keptTop(rows: readonly string[], { ids, offset }: InView, reading: string | null): number | undefined {
  const at = new Map(rows.map((id, i) => [id, i]));
  const wasAt = reading !== null && at.has(reading) ? ids.indexOf(reading) : -1;
  const kept = wasAt >= 0 ? wasAt : ids.findIndex((id) => at.has(id));
  return kept < 0 ? undefined : ((at.get(ids[kept]) as number) - kept) * ROW_HEIGHT + offset;
}
