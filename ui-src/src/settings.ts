/**
 * What this browser remembers about how the UI should look. Each setting has
 * a localStorage key of its own; what is missing or makes no sense there is
 * the default.
 *
 * What CSS can do alone is on <html>: `data-theme`, `data-palette`,
 * `data-method-colors` and `--row`, the row height. A component that needs a setting itself takes it
 * from useSettings().
 */
import { useSyncExternalStore } from 'react';

/** Sets of colours, each with a light and a dark version. styles.css has what is in them. */
export const PALETTES = ['default', 'catppuccin', 'gruvbox', 'solarized', 'tokyo-night', 'high-contrast'] as const;
export type Palette = (typeof PALETTES)[number];

export interface Settings {
  /** 'system' follows the OS, also while the page is open. */
  theme: 'system' | 'light' | 'dark';
  /** The colours, whichever theme is on. CSS does it. */
  palette: Palette;
  /** In Outgoing: each call under the request that made it, rather than one flat list. */
  grouped: boolean;
  /** For the list to draw: a bar next to the time that shows when a call ran within its request. */
  timeBar: boolean;
  /** A colour for each method. Off, GET is dim and every other one plain. CSS does it. */
  methodColors: boolean;
  /** Height of a list row in px, for the list to work out which rows are in view. CSS has it as `--row`. */
  rowHeight: 28 | 24;
  /** For the list to draw: a column with the size of the response. */
  sizeColumn: boolean;
  /** Whether the header has the mocks button only while a rule is on. */
  mocksButton: 'active' | 'always';
}

export const DEFAULTS: Readonly<Settings> = {
  theme: 'system',
  palette: 'default',
  grouped: false,
  timeBar: false,
  methodColors: false,
  rowHeight: 28,
  sizeColumn: false,
  mocksButton: 'active',
};

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface Field<T> {
  key: string;
  /** What is stored for each value. A null is stored as no key at all. */
  values: readonly (readonly [T, string | null])[];
}

const onOff: Field<boolean>['values'] = [
  [true, '1'],
  [false, '0'],
];

const FIELDS: { [K in keyof Settings]: Field<Settings[K]> } = {
  // The scripts in index.html and overlay.html read these two before the first paint.
  theme: { key: 'netbridge-theme', values: [['system', null], ['light', 'light'], ['dark', 'dark']] },
  palette: { key: 'netbridge-palette', values: PALETTES.map((p) => [p, p === 'default' ? null : p] as const) },
  grouped: { key: 'netbridge-group', values: onOff },
  timeBar: { key: 'netbridge-time-bar', values: onOff },
  methodColors: { key: 'netbridge-method-colors', values: onOff },
  rowHeight: { key: 'netbridge-row-height', values: [[28, '28'], [24, '24']] },
  sizeColumn: { key: 'netbridge-size-column', values: onOff },
  mocksButton: { key: 'netbridge-mocks-button', values: [['active', 'active'], ['always', 'always']] },
};

const NAMES = Object.keys(FIELDS) as (keyof Settings)[];

function readSetting<K extends keyof Settings>(storage: Store | null, name: K): Settings[K] {
  const { key, values } = FIELDS[name];
  try {
    const stored = storage?.getItem(key) ?? null;
    return values.find(([, text]) => text === stored)?.[0] ?? DEFAULTS[name];
  } catch {
    return DEFAULTS[name];
  }
}

/** Every setting, whatever is in `storage`; null stands for one that is blocked. */
export function readSettings(storage: Store | null): Settings {
  return Object.fromEntries(NAMES.map((name) => [name, readSetting(storage, name)])) as unknown as Settings;
}

/** Remembers one setting, if `storage` lets us. */
export function writeSetting<K extends keyof Settings>(storage: Store | null, name: K, value: Settings[K]): void {
  const { key, values } = FIELDS[name];
  const text = values.find(([v]) => v === value)?.[1] ?? null;
  try {
    if (text === null) storage?.removeItem(key);
    else storage?.setItem(key, text);
  } catch {
    /* blocked or full: it holds until the page is closed */
  }
}

export function isDefault(settings: Settings): boolean {
  return NAMES.every((name) => settings[name] === DEFAULTS[name]);
}

/** localStorage, or null where even asking for it throws. */
function browserStorage(): Store | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

// One copy for the page, so that every component sees a change at once.
let current: Settings = DEFAULTS;
const listeners = new Set<() => void>();

const light = () => window.matchMedia('(prefers-color-scheme: light)');

function apply(): void {
  const { dataset, style } = document.documentElement;
  dataset.theme = current.theme === 'system' ? (light().matches ? 'light' : 'dark') : current.theme;
  dataset.palette = current.palette;
  dataset.methodColors = current.methodColors ? 'on' : 'off';
  style.setProperty('--row', `${current.rowHeight}px`);
}

function publish(next: Settings): void {
  current = next;
  apply();
  for (const listener of listeners) listener();
}

/** Reads the settings and keeps them in step with the OS and with other tabs. Once per page, before the first render. */
export function startSettings(): void {
  publish(readSettings(browserStorage()));
  light().addEventListener('change', apply);
  window.addEventListener('storage', (e) => {
    // No key: all of the storage was cleared.
    if (e.key === null || NAMES.some((name) => FIELDS[name].key === e.key)) publish(readSettings(browserStorage()));
  });
}

export function setSetting<K extends keyof Settings>(name: K, value: Settings[K]): void {
  writeSetting(browserStorage(), name, value);
  publish({ ...current, [name]: value });
}

/** Back to the defaults. Their keys go, too: nothing is chosen any more. */
export function resetSettings(): void {
  try {
    const storage = browserStorage();
    for (const name of NAMES) storage?.removeItem(FIELDS[name].key);
  } catch {
    /* blocked */
  }
  publish(DEFAULTS);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The settings as they are now. Change them with setSetting() and resetSettings(). */
export function useSettings(): Settings {
  return useSyncExternalStore(subscribe, () => current);
}
