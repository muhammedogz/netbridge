import { type ReactNode, useState } from 'react';

const KEY = 'netbridge-open-';

function wasOpen(keep: string): boolean {
  try {
    return localStorage.getItem(KEY + keep) === '1';
  } catch {
    return false;
  }
}

function remember(keep: string, open: boolean): void {
  try {
    if (open) localStorage.setItem(KEY + keep, '1');
    else localStorage.removeItem(KEY + keep);
  } catch {
    /* it stays shut on the next call, then */
  }
}

/** A line that opens what is below it. What is shut isn't drawn at all. */
export function Fold({
  label,
  keep,
  open: atFirst = false,
  bad = false,
  action,
  children,
}: {
  label: ReactNode;
  /** A name to remember by whether it is open, for the next entry too. */
  keep?: string;
  open?: boolean;
  bad?: boolean;
  /** What can be done with what is in it, next to the line while it is open. */
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => (keep ? wasOpen(keep) : atFirst));
  return (
    <div className="part">
      <div className="fold-head">
        <button
          type="button"
          className={`unfold${bad ? ' bad' : ''}`}
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            if (keep) remember(keep, !open);
          }}
        >
          {label}
        </button>
        {open && action}
      </div>
      {open && children}
    </div>
  );
}

/** Not a value of its own: in another font than those. */
const EMPTY = <span className="empty-value">empty</span>;

/** Names with their values: headers, query parameters, or the claims of a token. A name can be there twice. */
export function Pairs({ of }: { of: readonly (readonly [string, string])[] }) {
  return (
    <dl className="pairs">
      {of.map(([name, value], i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the pairs of one entry never reorder
        <div key={i}>
          <dt>{name || EMPTY}</dt>
          <dd>{value || EMPTY}</dd>
        </div>
      ))}
    </dl>
  );
}
