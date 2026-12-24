import { Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CapturedRequest } from '../types';
import {
  copyText,
  formatRequestCurl,
  formatRequestFetch,
  formatRequestGrpcurl,
  formatRequestJSON,
  formatRequestMarkdown,
  formatRequestPrompt,
  formatRequestPython,
  isGrpcCall,
} from '../lib';
import { formatMswHandler, formatNock } from '../testcode';

interface MenuItem {
  label: string;
  build: (r: CapturedRequest) => string;
}

// The split button's primary action is the first item (Markdown essentials).
const ITEMS: MenuItem[] = [
  { label: 'Markdown — essentials', build: (r) => formatRequestMarkdown(r, false) },
  { label: 'Markdown — everything', build: (r) => formatRequestMarkdown(r, true) },
  { label: 'JSON — essentials', build: (r) => formatRequestJSON(r, false) },
  { label: 'JSON — everything', build: (r) => formatRequestJSON(r, true) },
];

const HTTP_ITEMS: MenuItem[] = [
  { label: 'cURL', build: (r) => formatRequestCurl(r) },
  { label: 'fetch (JS)', build: (r) => formatRequestFetch(r) },
  { label: 'Python — requests', build: (r) => formatRequestPython(r) },
  { label: 'MSW handler (test mock)', build: (r) => formatMswHandler(r) },
  { label: 'nock (test mock)', build: (r) => formatNock(r) },
];

const GRPC_ITEMS: MenuItem[] = [{ label: 'grpcurl', build: (r) => formatRequestGrpcurl(r) }];

// Separated in the menu: not a data format but a ready-to-paste agent briefing.
const AI_ITEM: MenuItem = { label: 'AI prompt — debug / explain', build: (r) => formatRequestPrompt(r) };

export function CopyMenu({ r }: { r: CapturedRequest }) {
  const [open, setOpen] = useState(false);
  const [flash, setFlash] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Clear a pending flash-reset timer if the menu unmounts (selection change).
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  const doCopy = async (item: MenuItem) => {
    await copyText(item.build(r));
    setOpen(false);
    setFlash(true);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(false), 1200);
  };

  return (
    <span className="copymenu" ref={rootRef}>
      <button
        type="button"
        className={`iconbtn copymenu-main ${flash ? 'flash' : ''}`}
        title={`copy this request as Markdown; the arrow has ${isGrpcCall(r) ? 'grpcurl' : 'cURL, fetch, MSW'} and more`}
        onClick={() => doCopy(ITEMS[0])}
      >
        <Copy aria-hidden />
        {flash ? 'copied!' : 'copy'}
      </button>
      <button
        type="button"
        className="iconbtn copymenu-caret"
        title={isGrpcCall(r) ? 'copy as grpcurl, JSON, …' : 'copy as cURL, fetch, MSW, …'}
        aria-label="more ways to copy"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        ▾
      </button>
      {open && (
        <div className="copymenu-pop" role="menu">
          {[...ITEMS, ...(isGrpcCall(r) ? GRPC_ITEMS : HTTP_ITEMS)].map((item) => (
            <button type="button" key={item.label} role="menuitem" onClick={() => doCopy(item)}>
              {item.label}
            </button>
          ))}
          <div className="copymenu-div" />
          <button type="button" role="menuitem" onClick={() => doCopy(AI_ITEM)}>
            {AI_ITEM.label}
          </button>
        </div>
      )}
    </span>
  );
}
