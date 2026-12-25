import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react';
import type { ExportKind } from '../lib';
import { type Settings, setSetting, useSettings } from '../settings';

const NEXT_THEME: Record<Settings['theme'], Settings['theme']> = { light: 'dark', dark: 'system', system: 'light' };

const EXPORTS: { kind: ExportKind; label: string }[] = [
  { kind: 'json', label: 'Export as JSON' },
  { kind: 'har', label: 'Export as HAR' },
];

export interface MenuActions {
  onHosts: () => void;
  onMocks: () => void;
  onAgent: () => void;
  onSettings: () => void;
  onHelp: () => void;
  onClear: () => void;
  /** `shownOnly`: just the rows that the filter lets through. */
  onExport: (kind: ExportKind, shownOnly: boolean) => void;
}

/** What the ⋯ button opens: all that isn't needed all the time. */
export function MoreMenu({
  actions,
  mocksOn,
  shown,
  version,
  onFilters,
  onClose,
}: {
  actions: MenuActions;
  mocksOn: number;
  /** How many rows the filter lets through, when it hides some. */
  shown: number | null;
  version?: string;
  onFilters: () => void;
  onClose: () => void;
}) {
  const { theme } = useSettings();
  const ref = useRef<HTMLDivElement>(null);
  // Some are only there on a narrow screen.
  const items = () => [...(ref.current?.querySelectorAll('button') ?? [])].filter((b) => b.offsetParent);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it opens
  useEffect(() => items()[0]?.focus(), []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') onClose();
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all.at(to % all.length)?.focus();
  };

  const item = (label: ReactNode, run: () => void, hint: ReactNode = '', narrow = false) => (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      className={narrow ? 'only-narrow' : ''}
      onClick={() => {
        onClose();
        run();
      }}
    >
      {label} <small>{hint}</small>
    </button>
  );

  return (
    <div className="copymenu-pop right more-pop" role="menu" aria-label="more" ref={ref} onKeyDown={onKeyDown}>
      {item('Filters…', onFilters, '', true)}
      {item('Clear', actions.onClear, '', true)}
      <hr className="only-narrow" />
      {item('Hosts', actions.onHosts, 'failures, p50, p95')}
      {item('Mock rules', actions.onMocks, mocksOn ? `${mocksOn} on` : '')}
      {item('Connect an AI agent', actions.onAgent)}
      <hr />
      {EXPORTS.map(({ kind, label }) => (
        <div role="none" key={kind}>
          {item(label, () => actions.onExport(kind, false))}
        </div>
      ))}
      {shown !== null &&
        EXPORTS.map(({ kind, label }) => (
          <div role="none" key={kind}>
            {item(label, () => actions.onExport(kind, true), `only the ${shown} shown`)}
          </div>
        ))}
      <hr />
      {/* Stays open, to go through the three. */}
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => setSetting('theme', NEXT_THEME[theme])}>
        Theme <small>{theme}</small>
      </button>
      {item('Settings…', actions.onSettings)}
      {item('Keys and filter syntax', actions.onHelp, '?')}
      {version && <p>netbridge {version}</p>}
    </div>
  );
}
