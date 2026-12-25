import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, useEffect, useRef, useState } from 'react';

/**
 * A panel that a button opens. A click elsewhere closes it, as when the focus
 * goes elsewhere, and so does Esc, which also puts the focus back on the button. `rootRef` goes around both,
 * and the panel needs the class `copymenu-pop`: that is how the page knows to
 * leave Esc and the arrows to it.
 */
export function usePopup(): {
  open: boolean;
  setOpen: (open: boolean) => void;
  rootRef: RefObject<HTMLDivElement | null>;
  buttonRef: RefObject<HTMLButtonElement | null>;
} {
  const [open, setOpen] = useState(false);
  /** What had the focus when it opened. The panel takes it before an effect here could look. */
  const beforeRef = useRef<Element | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onLeave = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      // On a phone the Filters button is hidden, and the ⋯ menu opened the panel.
      if (buttonRef.current?.offsetParent) buttonRef.current.focus();
      else if (beforeRef.current instanceof HTMLElement) beforeRef.current.focus();
    };
    document.addEventListener('mousedown', onLeave);
    document.addEventListener('focusin', onLeave);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onLeave);
      document.removeEventListener('focusin', onLeave);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const change = (next: boolean) => {
    if (next) beforeRef.current = document.activeElement;
    setOpen(next);
  };
  return { open, setOpen: change, rootRef, buttonRef };
}

/** Arrows, Home and End in a menu, which has the focus on its first item when it opens, or on the one with `data-first`. Tab leaves it. */
export function useMenuKeys(onClose: () => void): {
  ref: RefObject<HTMLDivElement | null>;
  onKeyDown: (e: ReactKeyboardEvent) => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  // Some are only there on a narrow screen.
  const items = () => [...(ref.current?.querySelectorAll('button') ?? [])].filter((b) => b.offsetParent);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it opens
  useEffect(() => (items().find((b) => b.dataset.first) ?? items()[0])?.focus(), []);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Tab') onClose();
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all.at(to % all.length)?.focus();
  };
  return { ref, onKeyDown };
}
