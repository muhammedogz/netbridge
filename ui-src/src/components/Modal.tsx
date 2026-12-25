import { type ReactNode, useEffect, useRef } from 'react';

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select, a[href], [tabindex="0"]';

/** Tab goes to the checked radio of a group and skips the others. */
const tabStop = (el: HTMLElement) => !(el instanceof HTMLInputElement && el.type === 'radio' && !el.checked);

/**
 * A dialog over the page. Focus moves into it (to `[data-autofocus]`, or the
 * dialog itself so its name is read out), Tab stays inside, Esc and a click
 * on the backdrop close it, and focus goes back where it came from.
 */
export function Modal({
  label,
  className = '',
  onClose,
  children,
}: {
  label: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const box = boxRef.current;
    (box?.querySelector<HTMLElement>('[data-autofocus]') ?? box)?.focus();
    const onKey = (e: KeyboardEvent) => {
      // A menu open inside the dialog takes its Esc first.
      if (e.key === 'Escape' && !box?.querySelector('.copymenu-pop')) closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      // The button for the mocks is gone once the last one is off: ⋯ leads to all of them.
      (before?.isConnected ? before : document.querySelector<HTMLElement>('header .more'))?.focus();
    };
  }, []);

  const trap = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !boxRef.current) return;
    const all = [...boxRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(tabStop);
    if (all.length === 0) return;
    const first = all[0];
    const last = all[all.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === boxRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click is a mouse shortcut; Esc and the close button work too
    <div
      className="resend-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={boxRef}
        className={`modal ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={trap}
      >
        {children}
      </div>
    </div>
  );
}
