import type { ReactNode } from 'react';
import type { ExportKind } from '../lib';
import { type Settings, setSetting, useSettings } from '../settings';
import { useMenuKeys } from '../usePopup';
import { pauseLabel } from './Paused';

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
  /** Pauses the list, or lets it go on. */
  onPause: () => void;
  /** `shownOnly`: just what the list shows. */
  onExport: (kind: ExportKind, shownOnly: boolean) => void;
}

/** What the ⋯ button opens: all that isn't needed all the time. */
export function MoreMenu({
  actions,
  mocksOn,
  waiting,
  canPause,
  shown,
  version,
  shared,
  onFilters,
  onClose,
}: {
  actions: MenuActions;
  mocksOn: number;
  /** How many entries a paused list doesn't show yet; null while it isn't paused. */
  waiting: number | null;
  canPause: boolean;
  /** What an export of the list has, when that isn't the entire session: `only 3 shown calls`. */
  shown: string | null;
  version?: string;
  shared?: boolean;
  onFilters: () => void;
  onClose: () => void;
}) {
  const { theme } = useSettings();
  const { ref, onKeyDown } = useMenuKeys(onClose);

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
      {canPause && item(pauseLabel(waiting), actions.onPause, '', true)}
      {item('Clear', actions.onClear, '', true)}
      <hr className="only-narrow" />
      {item('Hosts', actions.onHosts, 'failures, p50, p95')}
      {!shared && item('Mock rules', actions.onMocks, mocksOn ? `${mocksOn} on` : '')}
      {item('Connect an AI agent', actions.onAgent)}
      <hr />
      {EXPORTS.map(({ kind, label }) => (
        <div role="none" key={kind}>
          {item(label, () => actions.onExport(kind, false), waiting ? `without the ${waiting} new` : 'the entire session')}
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
