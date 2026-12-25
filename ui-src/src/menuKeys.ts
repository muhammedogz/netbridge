import type { KeyboardEvent } from 'react';

/** The keys inside a menu: arrows, Home and End go through its items, and Tab leaves it. */
export function menuKeys(e: KeyboardEvent<HTMLElement>, onClose: () => void): void {
  if (e.key === 'Tab') onClose();
  // Some are only there on a narrow screen.
  const items = [...e.currentTarget.querySelectorAll('button')].filter((b) => b.offsetParent);
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
  if (to === undefined || items.length === 0) return;
  e.preventDefault();
  items.at(to % items.length)?.focus();
}
