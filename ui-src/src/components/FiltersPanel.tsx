import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { CapturedRequest } from '../types';
import { durationBounds, NO_PICKS, type Picks, type StatusClass, sourceChoices, toggled } from '../filter';
import { shiftInside } from '../scroll';

// Status chips carry a color class so an active chip reads like the table.
const STATUS_ITEMS: { value: StatusClass; cls: string }[] = [
  { value: '2xx', cls: 's2' },
  { value: '3xx', cls: 's3' },
  { value: '4xx', cls: 's4' },
  { value: '5xx', cls: 's5' },
  { value: 'error', cls: 'err' },
  { value: 'pending', cls: '' },
];

const BASE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const SOURCE_TITLE: Record<string, string> = {
  fetch: 'calls made with fetch',
  http: 'every HTTP call of an app in Python, Go, Java and so on; on Node the calls made with node:http and the clients on it (axios, got, …)',
  http2: 'calls over HTTP/2 made with node:http2, on Node',
  grpc: 'gRPC calls',
  undici: 'calls made with undici directly, on Node',
  cache: 'calls Next.js answered without a request: from its cache, or with the response to an equal call',
  inbound: 'the requests your app answered',
  replay: 'calls resent from here',
};

function Chip({
  label,
  on,
  cls = '',
  title,
  onToggle,
}: {
  label: string;
  on: boolean;
  cls?: string;
  title?: string;
  onToggle: () => void;
}) {
  return (
    <button type="button" className={`chip ${on ? `on ${cls}` : ''}`} title={title} aria-pressed={on} onClick={onToggle}>
      {label}
    </button>
  );
}

function DurationInput({
  value,
  bad,
  placeholder,
  title,
  onChange,
}: {
  value: string;
  bad: boolean;
  placeholder: string;
  title: string;
  onChange: (v: string) => void;
}) {
  return (
    <input
      type="text"
      inputMode="decimal"
      className={bad ? 'invalid' : value.trim() ? 'set' : ''}
      placeholder={placeholder}
      title={title}
      aria-label={title}
      aria-invalid={bad}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

const MARGIN = 8;

/** Keeps a panel in the window: under its button if it fits there, and no higher than there is room for. */
function useInWindow(ref: { current: HTMLElement | null }) {
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.left = el.style.maxHeight = '';
    const { left, top, width } = el.getBoundingClientRect();
    const by = shiftInside(left, width, document.documentElement.clientWidth, MARGIN);
    if (by) el.style.left = `${el.offsetLeft + by}px`;
    el.style.maxHeight = `${window.innerHeight - top - MARGIN}px`;
  };
  // After each change: a filter that is picked can move the button.
  useLayoutEffect(fit);
  // biome-ignore lint/correctness/useExhaustiveDependencies: it reads nothing but the page
  useEffect(() => {
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
}

/** What the Filters button opens: status, method, source and duration. */
export function FiltersPanel({
  requests,
  withRequests,
  picks,
  onPicks,
}: {
  requests: readonly CapturedRequest[];
  /** Whether the list has requests in it, and not only calls. */
  withRequests: boolean;
  picks: Picks;
  onPicks: (picks: Picks) => void;
}) {
  const { methods, statuses, sources, durMin, durMax } = picks;
  const ref = useRef<HTMLFieldSetElement>(null);
  useEffect(() => ref.current?.querySelector('button')?.focus(), []);
  useInWindow(ref);

  // Common verbs always; unusual ones (HEAD, OPTIONS, …) only once captured.
  // A picked one stays after "clear", so that it can be unpicked here.
  const methodChips = useMemo(() => {
    const extra = new Set([...methods, ...requests.map((r) => r.method.toUpperCase())]);
    for (const m of BASE_METHODS) extra.delete(m);
    return [...BASE_METHODS, ...[...extra].sort()];
  }, [requests, methods]);

  const sourceChips = useMemo(() => {
    const some = sourceChoices(requests, sources, withRequests);
    return Object.keys(SOURCE_TITLE).filter((s) => some.has(s));
  }, [requests, sources, withRequests]);

  const { minBad, maxBad } = durationBounds(picks);
  const any = methods.size + statuses.size + sources.size > 0 || !!durMin.trim() || !!durMax.trim();

  return (
    <fieldset className="copymenu-pop filters-pop" aria-label="filters" ref={ref}>
      <fieldset className="chip-group">
        <legend>Status</legend>
        {STATUS_ITEMS.map(({ value, cls }) => (
          <Chip
            key={value}
            label={value}
            cls={cls}
            on={statuses.has(value)}
            onToggle={() => onPicks({ ...picks, statuses: toggled(statuses, value) })}
          />
        ))}
      </fieldset>
      <fieldset className="chip-group">
        <legend>Method</legend>
        {methodChips.map((m) => (
          <Chip
            key={m}
            label={m}
            cls={m}
            on={methods.has(m)}
            onToggle={() => onPicks({ ...picks, methods: toggled(methods, m) })}
          />
        ))}
      </fieldset>
      {(sourceChips.length > 1 || sources.size > 0) && (
        <fieldset className="chip-group">
          <legend>Source</legend>
          {sourceChips.map((s) => (
            <Chip
              key={s}
              label={s}
              title={SOURCE_TITLE[s]}
              on={sources.has(s)}
              onToggle={() => onPicks({ ...picks, sources: toggled(sources, s) })}
            />
          ))}
        </fieldset>
      )}
      <fieldset className="chip-group dur">
        <legend>Duration</legend>
        <DurationInput
          value={durMin}
          bad={minBad}
          placeholder="min"
          title="at least this long, e.g. 500, 500ms, 1.5s"
          onChange={(v) => onPicks({ ...picks, durMin: v })}
        />
        –
        <DurationInput
          value={durMax}
          bad={maxBad}
          placeholder="max"
          title="at most this long, e.g. 500, 500ms, 1.5s"
          onChange={(v) => onPicks({ ...picks, durMax: v })}
        />
      </fieldset>
      {/* Never disabled for real: the focus would be lost with the click. */}
      <button type="button" className="filters-clear" aria-disabled={!any} onClick={() => onPicks(NO_PICKS)}>
        Clear filters
      </button>
    </fieldset>
  );
}
