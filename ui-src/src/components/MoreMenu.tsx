import { type ReactNode, useEffect, useRef } from 'react';
import type { ExportKind } from '../lib';
import { menuKeys } from '../menuKeys';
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
  /** What an export of the filtered list has, when the filter hides something: `only the 3 shown`. */
  shown: string | null;
  version?: string;
  onFilters: () => void;
  onClose: () => void;
}) {
  const { theme } = useSettings();
  const ref = useRef<HTMLDivElement>(null);
  // The first one that is there: some are only on a narrow screen.
  useEffect(() => [...(ref.current?.querySelectorAll('button') ?? [])].find((b) => b.offsetParent)?.focus(), []);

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
    <div className="copymenu-pop right more-pop" role="menu" aria-label="more" ref={ref} onKeyDown={(e) => menuKeys(e, onClose)}>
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
            {item(label, () => actions.onExport(kind, true), shown)}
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
