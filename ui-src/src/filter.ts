/**
 * Row filtering for the request table: the header filter box and the chips.
 *
 * The filter box takes whitespace-separated terms that must all hold, in the
 * style of the Chrome DevTools network filter:
 *
 *   order_id             free text: url, method, status, source, error, headers, utf8 bodies
 *   -order_id            a leading "-" hides whatever the term matches
 *   status:not_found     a status, or the code of a gRPC call by name
 *   host:localhost:4318  keyed: url, host, path, method, status, source, from, op (GraphQL), kind
 *   host:=localhost:80   a leading "=" takes the whole attribute, not a part of it
 *   path:=/orders        that path, with any query or none
 *   op:=getuser          of an operation, its type or its name
 *   from:lib/user.ts:12  made from this code: a file, a line of it, or a function
 *
 * Matching is case-insensitive. A term with an unknown key is plain text, so
 * `localhost:4318` needs no escaping. No input can throw, and terms still
 * being typed ("-", "host:") are ignored rather than blanking the table.
 */
import { hostOf, madeFrom, readableBody, seenFrom, sideOf, statusName, statusOf, statusReason } from '../../src/protocol';
import type { CapturedRequest } from './types';

export type FilterKey = 'url' | 'host' | 'path' | 'method' | 'status' | 'source' | 'from' | 'op' | 'kind';

export interface FilterTerm {
  /** Attribute the term is scoped to; null for free text. */
  key: FilterKey | null;
  /** Lower-cased text to look for. */
  value: string;
  /** Leading "-": the row must NOT match. */
  negate: boolean;
  /** Leading "=" on a keyed value: equal to it, rather than containing it. */
  exact?: true;
}

// A Map rather than an object literal, so `constructor:x` can never resolve
// to a key through Object.prototype.
const KEYS = new Map<string, FilterKey>([
  ['url', 'url'],
  ['host', 'host'],
  ['domain', 'host'], // Chrome DevTools spelling
  ['path', 'path'],
  ['method', 'method'],
  ['status', 'status'],
  ['status-code', 'status'], // Chrome DevTools spelling
  ['source', 'source'],
  ['from', 'from'],
  ['op', 'op'],
  ['operation', 'op'],
  ['kind', 'kind'],
]);

/** The terms of a query. `cwd` is where netbridge was started, for the full paths of files. */
export function parseFilter(query: string, cwd = ''): FilterTerm[] {
  const terms: FilterTerm[] = [];
  for (const raw of query.toLowerCase().split(/\s+/)) {
    const negate = raw.startsWith('-');
    const token = negate ? raw.slice(1) : raw;
    const colon = token.indexOf(':');
    const key = colon > 0 ? KEYS.get(token.slice(0, colon)) : undefined;
    let value = key ? token.slice(colon + 1) : token;
    let exact = key !== undefined && value.startsWith('=');
    if (exact) value = value.slice(1);
    if (!value) continue;
    if (key === 'from') {
      const file = seenFrom(cwd, value);
      value = file.text;
      exact ||= file.exact;
    }
    terms.push({ key: key ?? null, value, negate, ...(exact && { exact }) });
  }
  // Free text last: it scans headers and bodies, so the cheap keyed terms get
  // the chance to reject a row first.
  return terms.sort((a, b) => Number(a.key === null) - Number(b.key === null));
}

/** One lower-cased searchable string per row: metadata, headers, and bodies that can be read. */
function haystack(r: CapturedRequest): string {
  let hay = `${r.method} ${r.url} ${r.status || ''} ${r.source || ''} ${r.error || ''}`;
  if (r.grpc) hay += ` ${statusName(r)} ${statusReason(r)}`;
  if (r.serverAction) hay += ` ${r.serverAction.name || ''} ${r.serverAction.file || ''}`;
  for (const h of [r.reqHeaders, r.resHeaders, r.resTrailers]) {
    for (const [k, v] of Object.entries(h || {})) hay += ` ${k}: ${v}`;
  }
  for (const side of ['request', 'response'] as const) hay += ` ${readableBody(sideOf(r, side)) ?? ''}`;
  return hay.toLowerCase();
}

/**
 * What free text each row was found to contain. The list is filtered anew
 * whenever a request comes in; reading every body each time would freeze a
 * long session. A row changes in place, and one that did starts over.
 */
const searched = new WeakMap<CapturedRequest, { of: unknown[]; hits: Map<string, boolean>; hay?: string }>();

function contains(r: CapturedRequest, text: string, hay: () => string): boolean {
  const of = [r.state, r.status, r.url, r.error, r.reqHeaders, r.resHeaders, r.resTrailers, r.reqBody, r.resBody];
  let known = searched.get(r);
  if (!known || known.of.some((v, i) => v !== of[i])) searched.set(r, (known = { of, hits: new Map() }));
  let hit = known.hits.get(text);
  if (hit === undefined) {
    // While a term is being typed: what doesn't contain `ord` has no `order`.
    if (known.hits.get(text.slice(0, -1)) === false) hit = false;
    else {
      const whole = known.hay ?? hay();
      // Protobuf takes a while to read, unlike text, which would only be there twice.
      if ([r.reqBodyEncoding, r.resBodyEncoding].includes('base64')) known.hay = whole;
      hit = whole.includes(text);
    }
    if (known.hits.size >= 100) known.hits.clear();
    known.hits.set(text, hit);
  }
  return hit;
}

interface UrlParts {
  /** As it stands in the url, and with the port it goes to by default. */
  hosts: string[];
  /** With the query, and without it. */
  paths: string[];
}

/** What the keyed terms look at. */
function urlParts(url: string): UrlParts {
  try {
    const u = new URL(url);
    const hosts = u.port ? [u.host] : [u.host, `${u.host}:${u.protocol === 'https:' ? 443 : 80}`];
    return { hosts: hosts.map((host) => host.toLowerCase()), paths: [u.pathname + u.search, u.pathname].map((path) => path.toLowerCase()) };
  } catch {
    // Unparseable url: match host: and path: against the whole string.
    const whole = url.toLowerCase();
    return { hosts: [whole], paths: [whole] };
  }
}

/**
 * `404`, `4xx` or `40x` (x is any digit), a prefix such as `5`, the row
 * states `error` and `pending`, or the name of a gRPC code. That one is also
 * found by the HTTP status that stands for the same.
 */
function statusMatches(r: CapturedRequest, value: string): boolean {
  if (value === 'error' || value === 'pending') return r.state === value;
  if (r.grpc && statusName(r).toLowerCase().startsWith(value)) return true;
  const status = statusOf(r);
  if (status == null || !/^[0-9x]{1,3}$/.test(value)) return false;
  const code = String(status);
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== 'x' && value[i] !== code[i]) return false;
  }
  return true;
}

export function matchesFilter(r: CapturedRequest, terms: readonly FilterTerm[]): boolean {
  // Built on first use: most filters never need the (body-sized) haystack.
  let hay: string | undefined;
  const text = () => (hay ??= haystack(r));
  let parts: UrlParts | undefined;
  for (const t of terms) {
    const has = (value: string) => (t.exact ? value === t.value : value.includes(t.value));
    let hit: boolean;
    switch (t.key) {
      case 'url':
        hit = has(r.url.toLowerCase());
        break;
      case 'host':
        hit = (parts ??= urlParts(r.url)).hosts.some(has);
        break;
      case 'path':
        hit = (parts ??= urlParts(r.url)).paths.some(has);
        break;
      case 'method':
        hit = r.method.toLowerCase() === t.value;
        break;
      case 'status':
        hit = statusMatches(r, t.value);
        break;
      case 'source':
        hit = (r.source || '') === t.value;
        break;
      case 'from':
        // Any line on the way to the call, not only the one the list shows.
        hit = (r.stack ?? []).some((line) => madeFrom(line, t.value, t.exact));
        break;
      case 'kind':
        // An inbound request's kind: page, navigation, prefetch, action, api.
        hit = (r.kind ?? '') === t.value;
        break;
      case 'op':
        // A GraphQL operation: `op:getuser`, or `op:mutation` for its type.
        hit = (r.gql ?? []).some((op) => op.toLowerCase().split(' ').some(has));
        break;
      default:
        hit = contains(r, t.value, text);
    }
    if (hit === t.negate) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Seeding from the CLI: `netbridge --hide <pattern>` pre-fills the box.
// ---------------------------------------------------------------------------

/**
 * The term that hides one --hide pattern. Keyed patterns are negated as
 * given (`method:options` becomes `-method:options`); anything else is a url
 * substring (`localhost:4318` becomes `-url:localhost:4318`), so an exclusion
 * never reaches into bodies. Null when the pattern isn't a single term.
 */
export function exclusionTerm(pattern: string): string | null {
  const p = pattern.trim();
  if (!p || p.startsWith('-') || /\s/.test(p)) return null;
  const [term] = parseFilter(p);
  if (!term) return null;
  return term.key ? `-${p}` : `-url:${p}`;
}

/** Puts the exclusion terms `filter` doesn't already contain in front of it. */
export function withExclusions(filter: string, patterns: readonly string[]): string {
  const present = new Set(filter.toLowerCase().split(/\s+/));
  const added: string[] = [];
  for (const pattern of patterns) {
    const term = exclusionTerm(pattern);
    if (term === null || present.has(term.toLowerCase())) continue;
    present.add(term.toLowerCase());
    added.push(term);
  }
  if (added.length === 0) return filter;
  return filter.trim() ? `${added.join(' ')} ${filter}` : added.join(' ');
}

// ---------------------------------------------------------------------------
// Terms made from an entry: its menu, and the hosts dialog.
// ---------------------------------------------------------------------------

/** The term that hides an entry and those like it: the same operation, action or path, whatever the query. */
export function hidingTerm(r: CapturedRequest): string {
  const [, op] = r.gql?.length === 1 ? r.gql[0].split(' ') : [];
  if (op) return `-op:=${op}`;
  // On the path of the page it is called from, which would go too.
  if (r.serverAction?.name) return `-${r.serverAction.name}`;
  try {
    return `-path:=${new URL(r.url).pathname}`;
  } catch {
    return `-url:=${r.url}`;
  }
}

export function withTerm(filter: string, term: string): string {
  return filter.split(/\s+/).includes(term) ? filter : `${filter.trim()} ${term}`.trim();
}

export function withoutTerm(filter: string, term: string): string {
  return filter
    .split(/\s+/)
    .filter((t) => t && t !== term)
    .join(' ');
}

/** What a hidingTerm() is about: the path, or the name of the operation or action. */
export const termText = (term: string) => term.replace(/^-(?:\w+:=)?/, '');

/** The filter for the calls to one host. The rest stays, but for what would hide each of its calls, such as an --hide. */
export function onlyHost(filter: string, host: string, requests: readonly CapturedRequest[]): string {
  const calls = requests.filter((r) => r.source !== 'inbound' && hostOf(r.url) === host);
  const rest = filter
    .split(/\s+/)
    .filter((t) => t && !/^-?(host|domain):/i.test(t) && calls.some((r) => matchesFilter(r, parseFilter(t))));
  return [...rest, `host:=${host}`].join(' ');
}

// ---------------------------------------------------------------------------
// Structured filters: chip toggles ANDed with the text query. Within one
// dimension selected values are ORed; an empty dimension matches everything.
// ---------------------------------------------------------------------------

export type StatusClass = '2xx' | '3xx' | '4xx' | '5xx' | 'error' | 'pending';

export interface StructuredFilter {
  methods: ReadonlySet<string>;
  statuses: ReadonlySet<StatusClass>;
  sources: ReadonlySet<string>;
  /** Inclusive duration bounds in ms; null leaves that side open. */
  minMs: number | null;
  maxMs: number | null;
}

/**
 * Parse a duration bound: "500", "500ms", "1s", "1.5 s" → ms. Bare numbers are
 * ms. Returns null for empty or unparseable input (i.e. no bound).
 */
export function parseDurationMs(input: string): number | null {
  const m = input
    .trim()
    .toLowerCase()
    .match(/^(\d+(?:\.\d+)?|\.\d+)\s*(ms|s)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === 's' ? n * 1000 : n;
}

export function statusClassOf(r: CapturedRequest): StatusClass | null {
  if (r.state === 'error') return 'error';
  if (r.state === 'pending') return 'pending';
  const status = statusOf(r);
  if (status != null && status >= 200 && status < 600) {
    return `${Math.floor(status / 100)}xx` as StatusClass;
  }
  return null;
}

/** A call worth a look: 4xx, 5xx, no answer at all, or a GraphQL answer that has errors in its 200. */
export function isFailed(r: CapturedRequest): boolean {
  const cls = statusClassOf(r);
  return cls === '4xx' || cls === '5xx' || cls === 'error' || !!r.gqlErrors?.length;
}

export function matchesStructured(r: CapturedRequest, f: StructuredFilter): boolean {
  if (f.methods.size > 0 && !f.methods.has(r.method.toUpperCase())) return false;
  if (f.statuses.size > 0) {
    const cls = statusClassOf(r);
    if (cls === null || !f.statuses.has(cls)) return false;
  }
  if (f.sources.size > 0 && !f.sources.has(r.source || '')) return false;
  if (f.minMs != null || f.maxMs != null) {
    // Pending rows have no duration yet, so they never satisfy a bound.
    const d = r.durationMs;
    if (d == null) return false;
    if (f.minMs != null && d < f.minMs) return false;
    if (f.maxMs != null && d > f.maxMs) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// What is picked in the Filters panel, durations as they were typed.
// ---------------------------------------------------------------------------

export interface Picks {
  methods: ReadonlySet<string>;
  statuses: ReadonlySet<StatusClass>;
  sources: ReadonlySet<string>;
  durMin: string;
  durMax: string;
}

/** The sources to pick from: those there are, and any that is picked. `inbound` only where the list has `requests`: it would leave nothing. */
export function sourceChoices(entries: readonly CapturedRequest[], picked: ReadonlySet<string>, requests: boolean): Set<string> {
  const seen = new Set<string>(entries.map((r) => r.source));
  if (!requests) seen.delete('inbound');
  for (const source of picked) seen.add(source);
  return seen;
}

export const NO_PICKS: Picks = { methods: new Set(), statuses: new Set(), sources: new Set(), durMin: '', durMax: '' };

export function toggled<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}

/** The duration bounds in ms. What can't be read, or a min above the max, is flagged and doesn't filter. */
export function durationBounds({ durMin, durMax }: Picks): {
  minMs: number | null;
  maxMs: number | null;
  minBad: boolean;
  maxBad: boolean;
} {
  const minMs = parseDurationMs(durMin);
  const maxMs = parseDurationMs(durMax);
  if (minMs != null && maxMs != null && minMs > maxMs) return { minMs: null, maxMs: null, minBad: true, maxBad: true };
  return { minMs, maxMs, minBad: minMs == null && durMin.trim() !== '', maxBad: maxMs == null && durMax.trim() !== '' };
}

/** Each pick that filters, by the name to show for it, with the picks that are left without it. */
export function activePicks(p: Picks): { label: string; without: Picks }[] {
  const { minMs, maxMs } = durationBounds(p);
  return [
    ...[...p.statuses].map((s) => ({ label: s, without: { ...p, statuses: toggled(p.statuses, s) } })),
    ...[...p.methods].map((m) => ({ label: m, without: { ...p, methods: toggled(p.methods, m) } })),
    ...[...p.sources].map((s) => ({ label: s, without: { ...p, sources: toggled(p.sources, s) } })),
    ...(minMs == null ? [] : [{ label: `≥ ${minMs} ms`, without: { ...p, durMin: '' } }]),
    ...(maxMs == null ? [] : [{ label: `≤ ${maxMs} ms`, without: { ...p, durMax: '' } }]),
  ];
}
