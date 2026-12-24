import { useMemo } from 'react';
import type { CapturedRequest } from '../types';
import { parseDurationMs, type StatusClass } from '../filter';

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
const SOURCES = ['fetch', 'http', 'http2', 'grpc', 'undici', 'cache', 'inbound', 'replay'];

const SOURCE_TITLE: Record<string, string> = {
  fetch: 'calls made with fetch',
  http: 'calls made with node:http and the clients on it (axios, got, …)',
  http2: 'calls made with node:http2',
  grpc: 'gRPC calls',
  undici: 'calls made with undici directly',
  cache: 'calls Next.js answered without a request: from its cache, or with the response to an equal call',
  inbound: 'the requests your app answered',
  replay: 'calls resent from here',
};

function Chip({
  label,
  on,
  cls,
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
    <button
      type="button"
      className={`chip${on ? ` on${cls ? ` ${cls}` : ''}` : ''}`}
      title={title}
      aria-pressed={on}
      onClick={onToggle}
    >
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
  const set = value.trim() !== '';
  return (
    <input
      type="text"
      inputMode="decimal"
      className={bad ? 'invalid' : set ? 'set' : ''}
      placeholder={placeholder}
      title={title}
      aria-label={title}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

interface Props {
  requests: CapturedRequest[];
  methods: ReadonlySet<string>;
  statuses: ReadonlySet<StatusClass>;
  sources: ReadonlySet<string>;
  durMin: string;
  durMax: string;
  onToggleMethod: (m: string) => void;
  onToggleStatus: (s: StatusClass) => void;
  onToggleSource: (s: string) => void;
  onDurMin: (v: string) => void;
  onDurMax: (v: string) => void;
  onClear: () => void;
}

export function FilterBar({
  requests,
  methods,
  statuses,
  sources,
  durMin,
  durMax,
  onToggleMethod,
  onToggleStatus,
  onToggleSource,
  onDurMin,
  onDurMax,
  onClear,
}: Props) {
  // Common verbs always; unusual ones (HEAD, OPTIONS, …) only once captured.
  // An active unusual chip stays visible after "clear" so it can be untoggled.
  const methodChips = useMemo(() => {
    const extra = new Set<string>();
    for (const r of requests) {
      const m = r.method.toUpperCase();
      if (!BASE_METHODS.includes(m)) extra.add(m);
    }
    for (const m of methods) if (!BASE_METHODS.includes(m)) extra.add(m);
    return [...BASE_METHODS, ...[...extra].sort()];
  }, [requests, methods]);

  // Only the sources there is something to pick from, and any picked one.
  const sourceChips = useMemo(() => {
    const seen = new Set<string>(sources);
    for (const r of requests) if (r.source) seen.add(r.source);
    return SOURCES.filter((s) => seen.has(s));
  }, [requests, sources]);

  // Unparseable text, or min above max, is flagged and ignored by the filter.
  const minMs = parseDurationMs(durMin);
  const maxMs = parseDurationMs(durMax);
  const inverted = minMs != null && maxMs != null && minMs > maxMs;
  const minBad = (durMin.trim() !== '' && minMs == null) || inverted;
  const maxBad = (durMax.trim() !== '' && maxMs == null) || inverted;

  const anyActive = methods.size + statuses.size + sources.size > 0 || !!durMin.trim() || !!durMax.trim();

  return (
    <fieldset id="filterbar" aria-label="quick filters">
      <fieldset className="chip-group">
        <legend className="chip-label">status</legend>
        {STATUS_ITEMS.map(({ value, cls }) => (
          <Chip key={value} label={value} cls={cls} on={statuses.has(value)} onToggle={() => onToggleStatus(value)} />
        ))}
      </fieldset>
      <fieldset className="chip-group">
        <legend className="chip-label">method</legend>
        {methodChips.map((m) => (
          <Chip key={m} label={m} cls={m} on={methods.has(m)} onToggle={() => onToggleMethod(m)} />
        ))}
      </fieldset>
      {(sourceChips.length > 1 || sources.size > 0) && (
        <fieldset className="chip-group">
          <legend className="chip-label">via</legend>
          {sourceChips.map((s) => (
            <Chip key={s} label={s} title={SOURCE_TITLE[s]} on={sources.has(s)} onToggle={() => onToggleSource(s)} />
          ))}
        </fieldset>
      )}
      <fieldset className="chip-group dur">
        <legend className="chip-label">time</legend>
        <DurationInput
          value={durMin}
          bad={minBad}
          placeholder="min"
          title="at least this long, e.g. 500, 500ms, 1.5s"
          onChange={onDurMin}
        />
        –
        <DurationInput
          value={durMax}
          bad={maxBad}
          placeholder="max"
          title="at most this long, e.g. 500, 500ms, 1.5s"
          onChange={onDurMax}
        />
      </fieldset>
      {anyActive && (
        <button type="button" className="chip reset" onClick={onClear}>
          ✕ reset
        </button>
      )}
    </fieldset>
  );
}
