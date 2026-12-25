import { type RefObject, useEffect, useRef, useState } from 'react';

/**
 * A panel that a button opens. A click elsewhere closes it, and so does Esc,
 * which also puts the focus back on the button. `rootRef` goes around both,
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
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      // On a phone the Filters button is hidden, and the ⋯ menu opened the panel.
      if (buttonRef.current?.offsetParent) buttonRef.current.focus();
      else if (beforeRef.current instanceof HTMLElement) beforeRef.current.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const change = (next: boolean) => {
    if (next) beforeRef.current = document.activeElement;
    setOpen(next);
  };
  return { open, setOpen: change, rootRef, buttonRef };
}
