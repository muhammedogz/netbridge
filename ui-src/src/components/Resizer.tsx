import { type KeyboardEvent, type PointerEvent, useLayoutEffect, useState } from 'react';

const KEY = 'netbridge-list-width';
/** For the keys, and to read out; the CSS has the limits that count. */
const MIN = 200;

function storedWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(KEY));
    return n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** The list, which is in front of the handle. */
const listOf = (handle: Element) => handle.parentElement?.querySelector('#list')?.getBoundingClientRect();

/**
 * The handle between the list and the open entry. It sets how wide the list
 * is, as `--list-width`; the CSS keeps room for both, whatever is stored.
 */
export function Resizer() {
  const [width, setWidth] = useState(storedWidth);
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => {
    const { style } = document.documentElement;
    if (width === null) style.removeProperty('--list-width');
    else style.setProperty('--list-width', `${width}px`);
  }, [width]);

  const keep = (px: number | null) => {
    setWidth(px);
    try {
      if (px === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, String(px));
    } catch {
      /* it lasts until the page is reloaded, then */
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    if (!dragging) return;
    setDragging(false);
    // What the list actually got, within the limits of the CSS. A mere click changes nothing.
    const list = listOf(e.currentTarget);
    if (list && width !== null) keep(Math.round(list.width));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const by = { ArrowLeft: -20, ArrowRight: 20 }[e.key];
    const list = listOf(e.currentTarget);
    if (!by || !list) return;
    e.preventDefault();
    keep(Math.max(MIN, Math.min(Math.round(list.width) + by, window.innerWidth - 320)));
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: an <hr> takes no focus
    <div
      className={`resizer${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="width of the list"
      aria-valuemin={MIN}
      aria-valuenow={width ?? 340}
      tabIndex={0}
      title="drag to resize, double-click for the default"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
      }}
      onPointerMove={(e) => {
        const list = dragging && listOf(e.currentTarget);
        if (list) setWidth(Math.max(1, Math.round(e.clientX - list.left)));
      }}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => keep(null)}
      onKeyDown={onKeyDown}
    />
  );
}
