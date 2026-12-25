/**
 * Where the request list stands when its rows change: what the user is looking
 * at stays where it is, although rows come and go around it.
 *
 * Every row is one line of the height picked in the settings, and the header
 * that sticks to the top is HEAD_HEIGHT (see `#list` in styles.css).
 */

export const HEAD_HEIGHT = 28;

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
export function keptTop(
  rows: readonly string[],
  { ids, offset }: InView,
  reading: string | null,
  rowHeight: number
): number | undefined {
  const at = new Map(rows.map((id, i) => [id, i]));
  const wasAt = reading !== null && at.has(reading) ? ids.indexOf(reading) : -1;
  const kept = wasAt >= 0 ? wasAt : ids.findIndex((id) => at.has(id));
  return kept < 0 ? undefined : ((at.get(ids[kept]) as number) - kept) * rowHeight + offset;
}

/** How many rows end above the lower edge of the list. */
export function rowsAbove(bottom: number, rowHeight: number): number {
  return Math.max(0, Math.floor((bottom - HEAD_HEIGHT) / rowHeight));
}

/** The rows that all of is in view: from the first one below the header up to the end. */
export function wholeRows<T>(rows: readonly T[], top: number, height: number, rowHeight: number): readonly T[] {
  return rows.slice(Math.ceil(top / rowHeight), rowsAbove(top + height, rowHeight));
}

/**
 * The scroll position that brings a row into view. The next one that ↑ ↓ go
 * to moves the list by a row; one from further away comes with rows around
 * it. Undefined when the row is in view already.
 */
export function shownTop(index: number, top: number, height: number, rowHeight: number): number | undefined {
  const highest = index * rowHeight; // the header covers what is above the row then
  const lowest = highest + HEAD_HEIGHT + rowHeight - height;
  if (top <= highest && top >= lowest) return undefined;
  const near = 2 * rowHeight;
  if (top > highest && top - highest <= near) return highest;
  if (top < lowest && lowest - top <= near) return lowest;
  return Math.max(0, highest - height / 3);
}

/**
 * Which of `count` lines to draw, `over` more than fit on each side. `top` can
 * lie past the end: a filter just took lines away and the browser hasn't
 * scrolled back yet. Those at the end are drawn then. A gap as high as the old
 * list would hold the page there, and bring it back only step by step.
 */
export function drawnRange(count: number, top: number, height: number, lineHeight: number, over: number): { start: number; end: number } {
  const from = Math.max(0, Math.min(top, count * lineHeight - height));
  return {
    start: Math.max(0, Math.floor(from / lineHeight) - over),
    end: Math.min(count, Math.ceil((from + height) / lineHeight) + over),
  };
}

/** What of a DOMRect is needed here. */
export interface Box {
  left: number;
  top: number;
  bottom: number;
}

/**
 * Where a menu opens that a key asked for: at the row, if that is in view in
 * the list, or else at the head of the pane, which has the same entry open.
 */
export function menuPoint(row: Box | null, list: Box | null, head: Box | null): { x: number; y: number } | null {
  if (row && list && row.top >= list.top + HEAD_HEIGHT && row.bottom <= list.bottom) return { x: row.left + 60, y: row.bottom };
  return head && { x: head.left + 16, y: head.bottom };
}

/** How far to move a panel from `left` to leave `margin` on the right, or else on the left, of a window that is `wide`. */
export function shiftInside(left: number, width: number, wide: number, margin: number): number {
  return Math.max(margin, Math.min(left, wide - margin - width)) - left;
}
