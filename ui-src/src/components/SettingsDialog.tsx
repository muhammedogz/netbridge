import { type ReactNode, useId } from 'react';
import { isDefault, type Palette, PALETTES, resetSettings, type Settings, setSetting, useSettings } from '../settings';
import { Modal } from './Modal';

/** The settings that are on or off. */
type Switch = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

function SettingRow({ id, label, hint, children }: { id: string; label: string; hint: string; children: ReactNode }) {
  return (
    <div className="setting">
      <div>
        <div id={id}>{label}</div>
        <p id={`${id}-hint`}>{hint}</p>
      </div>
      {children}
    </div>
  );
}

function SwitchRow({ name, label, hint }: { name: Switch; label: string; hint: string }) {
  const id = useId();
  const on = useSettings()[name];
  return (
    <SettingRow id={id} label={label} hint={hint}>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={on}
        aria-labelledby={id}
        aria-describedby={`${id}-hint`}
        onClick={() => setSetting(name, !on)}
      />
    </SettingRow>
  );
}

function ChoiceRow<K extends keyof Settings>({
  name,
  label,
  hint,
  choices,
}: {
  name: K;
  label: string;
  hint: string;
  choices: [Settings[K], string][];
}) {
  const id = useId();
  const value = useSettings()[name];
  return (
    <SettingRow id={id} label={label} hint={hint}>
      <div className="segments" role="radiogroup" aria-labelledby={id} aria-describedby={`${id}-hint`}>
        {choices.map(([choice, text]) => (
          <label key={text}>
            <input type="radio" name={id} checked={value === choice} onChange={() => setSetting(name, choice)} />
            <span>{text}</span>
          </label>
        ))}
      </div>
    </SettingRow>
  );
}

const PALETTE_NAMES: Record<Palette, string> = {
  default: 'Default',
  catppuccin: 'Catppuccin',
  gruvbox: 'Gruvbox',
  solarized: 'Solarized',
  'tokyo-night': 'Tokyo Night',
  'high-contrast': 'High contrast',
};

function PaletteRow() {
  const id = useId();
  const { palette } = useSettings();
  return (
    <SettingRow id={id} label="Colours" hint="Each has a light and a dark version.">
      <div className="palettes" role="radiogroup" aria-labelledby={id} aria-describedby={`${id}-hint`}>
        {PALETTES.map((p) => (
          <label key={p}>
            <input type="radio" name={id} checked={palette === p} onChange={() => setSetting('palette', p)} />
            <span className="choice">
              <span className="swatch" data-palette={p} aria-hidden="true">
                Aa <i />
                <i />
              </span>
              {PALETTE_NAMES[p]}
            </span>
          </label>
        ))}
      </div>
    </SettingRow>
  );
}

/** How the UI looks in this browser. Every change shows at once behind the dialog. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const same = isDefault(useSettings());
  return (
    <Modal label="settings" className="settings-modal" onClose={onClose}>
      <h2>Settings</h2>
      <h3>Appearance</h3>
      <ChoiceRow
        name="theme"
        label="Theme"
        hint="System follows your computer."
        choices={[
          ['system', 'System'],
          ['light', 'Light'],
          ['dark', 'Dark'],
        ]}
      />
      <PaletteRow />
      <ChoiceRow
        name="rowHeight"
        label="Row height"
        hint="24 px fits more rows on the screen."
        choices={[
          [28, '28 px'],
          [24, '24 px'],
        ]}
      />
      <SwitchRow name="methodColors" label="Method colours" hint="A colour of its own for GET, POST and so on." />
      <h3>List</h3>
      <SwitchRow name="grouped" label="Group calls" hint="In Outgoing: each call under the request that made it." />
      <SwitchRow name="timeBar" label="Time as a bar" hint="Next to the time: when a call ran within its request, and when each call of a request ran. It needs a wide list, so it goes while a call is open." />
      <SwitchRow name="sizeColumn" label="Size column" hint="In Outgoing: how big each response was. It needs a wide list, too." />
      <ChoiceRow
        name="mocksButton"
        label="Mocks button"
        hint="When the top bar has it. The ⋯ menu always does."
        choices={[
          ['active', 'While a rule is on'],
          ['always', 'Always'],
        ]}
      />
      <div className="modal-actions">
        {/* Never disabled for real: the focus would be lost with the click. */}
        <button type="button" className="modal-left" aria-disabled={same} onClick={() => same || resetSettings()}>
          Reset to defaults
        </button>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
