import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { copyText } from '../lib';

/** Copies a text, and for a moment says that it did. */
export function useCopied(): [copied: boolean, copy: (text: string) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (text: string) => {
    await copyText(text);
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1200);
  };
  return [copied, copy];
}

export function CopyButton({
  text,
  label = 'copy',
  className = 'iconbtn',
  title,
}: {
  text: string | (() => string);
  label?: string;
  className?: string;
  title?: string;
}) {
  const [copied, copy] = useCopied();
  return (
    <button
      type="button"
      className={`${className} ${copied ? 'flash' : ''}`.trim()}
      title={title}
      onClick={() => copy(typeof text === 'function' ? text() : text)}
    >
      {copied ? 'copied!' : label}
    </button>
  );
}

/** The same as an icon. */
export function CopyIcon({ text, name }: { text: string | (() => string); name: string }) {
  const [copied, copy] = useCopied();
  return (
    <button
      type="button"
      className={`quiet icon${copied ? ' flash' : ''}`}
      title={copied ? 'copied' : name}
      aria-label={copied ? 'copied' : name}
      onClick={() => copy(typeof text === 'function' ? text() : text)}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
    </button>
  );
}
