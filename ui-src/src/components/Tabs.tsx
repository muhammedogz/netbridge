import type { Tab } from '../nav';

const TABS: { tab: Tab; label: string; title: string }[] = [
  { tab: 'calls', label: 'Outgoing', title: 'the calls your server made' },
  { tab: 'requests', label: 'Incoming', title: 'the requests your server received, with the calls each one made' },
];

/** The switch between the two lists. `alone`: requests that failed although none of their calls did. */
export function Tabs({ tab, alone, onTab }: { tab: Tab; alone: number; onTab: (tab: Tab) => void }) {
  return (
    <fieldset className="tabs" aria-label="what to list">
      {TABS.map(({ tab: own, label, title }) => {
        // Nothing in Outgoing says so, and Incoming marks each of them.
        const failed = own === 'requests' && tab === 'calls' ? alone : 0;
        return (
          <button
            type="button"
            key={own}
            aria-pressed={tab === own}
            title={failed ? `${title}\n${failed} failed although no call of ${failed === 1 ? 'it' : 'theirs'} did` : title}
            onClick={() => onTab(own)}
          >
            <span data-label={label}>{label}</span>
            {failed > 0 && <small>{failed} failed</small>}
          </button>
        );
      })}
    </fieldset>
  );
}
