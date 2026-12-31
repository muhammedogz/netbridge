/**
 * What differs between two calls, field by field: the one that went well and
 * the one that didn't. It says what differs, and not that this was the cause.
 *
 * For the browser bundle too, so no Node APIs.
 */
import { exactJson, exactText, prettyJson } from './json';
import {
  REDACTED,
  graphqlFields,
  noBody,
  readableBody,
  sideOf,
  startedAt,
  statusName,
  statusOf,
  storedBytes,
  tokenTiming,
} from './protocol';
import type { DecodedToken, Entry } from './protocol';

type Side = 'request' | 'response';

export type Part = 'method' | 'url' | 'query' | 'request header' | 'token' | 'request body' | 'status' | 'response header' | 'response body';

export interface Difference {
  part: Part;
  /** Which one of its kind: a header, a claim, `items[0].qty`. Empty when it is about the whole. */
  name: string;
  /** Undefined for what the call doesn't have. */
  before?: string;
  after?: string;
}

export interface Comparison {
  differences: Difference[];
  /** Headers that differ from call to call by nature, such as `date`. */
  quiet: string[];
  /** Headers that both have, with values that netbridge hid: they may differ. */
  hidden: string[];
  /** What else couldn't be compared. */
  notes: string[];
  /** Differences in bodies past the most that are listed. */
  more: number;
}

const MAX_PER_BODY = 100;

/** Ids of a request, times, and what follows from the body. */
const QUIET_HEADER =
  /^(?:date|age|expires|last-modified|etag|content-length|content-md5|digest|server-timing|traceparent|tracestate|baggage|sentry-trace|b3|cf-ray|x-runtime|x-response-time|x-timer|x-cloud-trace-context|idempotency-key|x-amz-id-2|x-amz-cf-id)$|^x-(?:b3|datadog)-|(?:request|correlation|trace|span)-?id$|ratelimit-(?:remaining|reset)$/;
/** Claims that every token has a value of its own for. Whether it was valid is said in words. */
const QUIET_CLAIM = new Set(['exp', 'iat', 'nbf', 'jti', 'ath']);
/** What a token has in its header that can make it another one: `jwk` is the key of a DPoP proof. */
const JOSE_NAMES = ['alg', 'kid', 'jwk'];

const has = (o: object, key: string) => Object.hasOwn(o, key);

/** The keys of both, those of the first one first. */
const keysOf = (a: object, b: object) => [...Object.keys(a), ...Object.keys(b).filter((key) => !has(a, key))];

type Report = (name: string, before: string | undefined, after: string | undefined) => void;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

/** The values of a query or a form, by name. */
function fieldsOf(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const pair of text.split('&').filter(Boolean)) {
    const at = pair.indexOf('=');
    const name = decoded(at < 0 ? pair : pair.slice(0, at));
    const value = at < 0 ? '' : decoded(pair.slice(at + 1));
    const known = fields.get(name);
    fields.set(name, known === undefined ? value : `${known}, ${value}`);
  }
  return fields;
}

function compareFields(a: Map<string, string>, b: Map<string, string>, report: Report): void {
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(name) !== b.get(name)) report(name, a.get(name), b.get(name));
  }
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const under = (path: string, key: string) => (/^[\w$-]+$/.test(key) ? `${path}${path && '.'}${key}` : `${path}[${JSON.stringify(key)}]`);

/** The `id` of every item, when each has one of its own. */
function idsOf(items: readonly unknown[]): string[] | null {
  const ids = items.map((item) => (isObject(item) && has(item, 'id') && typeof item.id === 'string' ? exactText(item.id) : undefined));
  return ids.every((id): id is string => id !== undefined) && new Set(ids).size === ids.length ? ids : null;
}

function compareLists(a: readonly unknown[], b: readonly unknown[], path: string, report: Report): void {
  const [idsA, idsB] = [idsOf(a), idsOf(b)];
  if (idsA && idsB && a.length > 0 && b.length > 0) {
    const inB = new Map(idsB.map((id, i) => [id, b[i]]));
    const inA = new Set(idsA);
    for (const [i, id] of idsA.entries()) {
      if (inB.has(id)) compareJson(a[i], inB.get(id), `${path}[id=${id}]`, report);
      else report(`${path}[id=${id}]`, exactText(a[i]), undefined);
    }
    for (const [i, id] of idsB.entries()) if (!inA.has(id)) report(`${path}[id=${id}]`, undefined, exactText(b[i]));
    const [orderA, orderB] = [idsA.filter((id) => inB.has(id)), idsB.filter((id) => inA.has(id))].map((ids) => ids.join(', '));
    if (orderA !== orderB) report(`${path}${path && ' '}(order by id)`, orderA, orderB);
    return;
  }
  // One item more would make all behind it differ.
  let start = 0;
  let end = 0;
  if (a.length !== b.length) {
    const [textsA, textsB] = [a, b].map((items) => items.map((item) => exactText(item)));
    const shorter = Math.min(a.length, b.length);
    while (start < shorter && textsA[start] === textsB[start]) start++;
    while (end < shorter - start && textsA[a.length - 1 - end] === textsB[b.length - 1 - end]) end++;
  }
  const [lastA, lastB] = [a.length - end, b.length - end];
  for (let i = start; i < Math.max(lastA, lastB); i++) {
    if (i < lastA && i < lastB) compareJson(a[i], b[i], `${path}[${i}]`, report);
    else report(`${path}[${i}]`, i < lastA ? exactText(a[i]) : undefined, i < lastB ? exactText(b[i]) : undefined);
  }
}

/** Two values of exactJson(). */
function compareJson(a: unknown, b: unknown, path: string, report: Report): void {
  if (Array.isArray(a) && Array.isArray(b)) {
    compareLists(a, b, path, report);
    return;
  }
  if (isObject(a) && isObject(b)) {
    const keys = keysOf(a, b);
    // An answer and an error, say: field by field that would be a list of all there is.
    const isOther = !keys.some((key) => has(a, key) && has(b, key)) && Object.keys(a).length > 0 && Object.keys(b).length > 0;
    if (!isOther) {
      for (const key of keys) {
        if (has(a, key) && has(b, key)) compareJson(a[key], b[key], under(path, key), report);
        else report(under(path, key), has(a, key) ? exactText(a[key]) : undefined, has(b, key) ? exactText(b[key]) : undefined);
      }
      return;
    }
  }
  const [before, after] = [exactText(a), exactText(b)];
  if (before !== after) report(path, before, after);
}

/** The lines between those that both begin and end with. */
function compareText(a: string, b: string, report: Report): void {
  if (a === b) return;
  const [linesA, linesB] = [a, b].map((text) => text.split(/\r?\n/));
  const shorter = Math.min(linesA.length, linesB.length);
  let start = 0;
  let end = 0;
  while (start < shorter && linesA[start] === linesB[start]) start++;
  while (end < shorter - start && linesA[linesA.length - 1 - end] === linesB[linesB.length - 1 - end]) end++;
  const [partA, partB] = [linesA, linesB].map((lines) => lines.slice(start, lines.length - end));
  const count = Math.max(partA.length, partB.length);
  if (count === 0) return; // only the line ends differ
  const name = Math.max(linesA.length, linesB.length) === 1 ? '' : count === 1 ? `line ${start + 1}` : `lines ${start + 1}-${start + count}`;
  report(name, partA.length ? partA.join('\n') : undefined, partB.length ? partB.join('\n') : undefined);
}

const typeOf = (e: Entry, side: Side) => sideOf(e, side).headers?.['content-type'] ?? '';

/** The text between the parts of a multipart body: every request has another one. */
const BOUNDARY = /\bboundary="?([^";]+)/i;

function textOf(e: Entry, side: Side): string | undefined {
  const text = readableBody(sideOf(e, side));
  const boundary = BOUNDARY.exec(typeOf(e, side))?.[1];
  return boundary ? text?.split(boundary).join('boundary') : text;
}

function compareBodies(a: Entry, b: Entry, side: Side, out: Comparison): void {
  const [sideA, sideB] = [sideOf(a, side), sideOf(b, side)];
  if (!sideA.body && !sideB.body) return;
  if ([a, b].some((e) => !sideOf(e, side).body && noBody(e, side) !== '(none)')) {
    out.notes.push(`the ${side} body of one call was not captured`);
    return;
  }
  const isCut = sideA.truncated || sideB.truncated;
  if (isCut) out.notes.push(`a ${side} body was cut at capture: only the part that was kept is compared`);

  let found: Difference[] = [];
  let count = 0;
  const report: Report = (name, before, after) => {
    if (++count <= MAX_PER_BODY) found.push({ part: `${side} body`, name, before, after });
  };
  const [textA, textB] = [textOf(a, side), textOf(b, side)];
  if (textA === undefined || textB === undefined) {
    const say = (body: string | undefined, text: string | undefined, encoding: typeof sideA.encoding) =>
      body && (text ?? `binary, ${storedBytes(body, encoding)} bytes`);
    if (sideA.body !== sideB.body) report('', say(sideA.body, textA, sideA.encoding) || undefined, say(sideB.body, textB, sideB.encoding) || undefined);
  } else if (!textA || !textB) {
    report('', textA || undefined, textB || undefined);
  } else if ([a, b].every((e) => /x-www-form-urlencoded/i.test(typeOf(e, side)))) {
    compareFields(fieldsOf(textA), fieldsOf(textB), report);
  } else {
    const [jsonA, jsonB] = isCut ? [] : [exactJson(textA), exactJson(textB)];
    try {
      if (jsonA !== undefined && jsonB !== undefined) compareJson(jsonA, jsonB, '', report);
      else if (jsonA !== undefined || jsonB !== undefined) report('', textA, textB);
      else compareText(prettyJson(textA, isCut) ?? textA, prettyJson(textB, isCut) ?? textB, report);
    } catch {
      // Nested too deep to go through.
      [found, count] = [[], 0];
      compareText(textA, textB, report);
    }
  }
  out.differences.push(...found);
  out.more += count - found.length;
}

// ---------------------------------------------------------------------------
// Headers and tokens
// ---------------------------------------------------------------------------

const tokenIn = (e: Entry, side: Side, header: string): DecodedToken | undefined =>
  side === 'request' ? e.reqTokens?.find((t) => t.header === header) : undefined;

function validity(t: DecodedToken, e: Entry): string {
  const timing = tokenTiming(t.claims, startedAt(e));
  return timing?.bad ? timing.text : 'valid at the time of the call';
}

function compareTokens(a: Entry, tokenA: DecodedToken, b: Entry, tokenB: DecodedToken, out: Comparison): void {
  const { header } = tokenA;
  // Two tokens in one call can both have an `aud`.
  const isOneOfMany = [a, b].some((e) => (e.reqTokens?.length ?? 0) > 1);
  const report: Report = (name, before, after) => out.differences.push({ part: 'token', name: isOneOfMany ? `${header} ${name}` : name, before, after });
  const compare = (from: Record<string, unknown>, to: Record<string, unknown>, names: readonly string[]) => {
    for (const name of names) {
      if (has(from, name) && has(to, name)) compareJson(from[name], to[name], name, report);
      else if (has(from, name) || has(to, name)) report(name, has(from, name) ? exactText(from[name]) : undefined, has(to, name) ? exactText(to[name]) : undefined);
    }
  };
  // A server hands out a new nonce for each proof.
  const isQuiet = (claim: string) => QUIET_CLAIM.has(claim) || (header === 'dpop' && claim === 'nonce');
  if (tokenA.scheme !== tokenB.scheme) report('scheme', tokenA.scheme, tokenB.scheme);
  compare(tokenA.jose, tokenB.jose, JOSE_NAMES);
  compare(tokenA.claims, tokenB.claims, keysOf(tokenA.claims, tokenB.claims).filter((name) => !isQuiet(name)));
  const [isBadA, isBadB] = [tokenTiming(tokenA.claims, startedAt(a))?.bad, tokenTiming(tokenB.claims, startedAt(b))?.bad];
  if (isBadA !== isBadB) report('validity', validity(tokenA, a), validity(tokenB, b));
}

function compareHeaders(a: Entry, b: Entry, side: Side, out: Comparison): void {
  const [headersA, headersB] = [sideOf(a, side).headers ?? {}, sideOf(b, side).headers ?? {}];
  const shownOf = (e: Entry, headers: Record<string, string>, name: string) => {
    if (!has(headers, name)) return undefined;
    const token = tokenIn(e, side, name);
    if (token) return `${token.scheme ?? ''} JWT`.trim();
    return name === 'content-type' ? headers[name].replace(BOUNDARY, 'boundary=…') : headers[name];
  };
  for (const name of keysOf(headersA, headersB)) {
    const [tokenA, tokenB] = [tokenIn(a, side, name), tokenIn(b, side, name)];
    if (tokenA && tokenB) {
      compareTokens(a, tokenA, b, tokenB, out);
      continue;
    }
    const [before, after] = [shownOf(a, headersA, name), shownOf(b, headersB, name)];
    if (before === after) {
      if (before?.includes(REDACTED) && !out.hidden.includes(name)) out.hidden.push(name);
      continue;
    }
    // One that a request came without can be what the server wanted.
    const isQuiet = QUIET_HEADER.test(name) && (side === 'response' || (before !== undefined && after !== undefined));
    if (!isQuiet) out.differences.push({ part: `${side} header`, name, before, after });
    else if (!out.quiet.includes(name)) out.quiet.push(name);
  }
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/** The url without its query, and the query. */
function splitUrl(url: string): [bare: string, query: string] {
  const [whole] = url.split('#', 1);
  const at = whole.indexOf('?');
  return at < 0 ? [whole, ''] : [whole.slice(0, at), whole.slice(at + 1)];
}

/** How a call ended: `404`, `NOT_FOUND`, `ECONNREFUSED`, `200, then socket hang up`. */
export function ending(e: Entry): string {
  const status = statusName(e);
  if (e.state === 'pending') return 'still running';
  if (e.state !== 'error' || e.grpc) return status;
  return [status, e.error || 'failed'].filter(Boolean).join(', then ');
}

/** What was sent comes first, then what came back. */
export function compareCalls(a: Entry, b: Entry): Comparison {
  const out: Comparison = { differences: [], quiet: [], hidden: [], notes: [], more: 0 };
  const report = (part: Part): Report => (name, before, after) => {
    if (before !== after) out.differences.push({ part, name, before, after });
  };
  const [[urlA, queryA], [urlB, queryB]] = [splitUrl(a.url), splitUrl(b.url)];
  report('method')('', a.method, b.method);
  report('url')('', urlA, urlB);
  compareFields(fieldsOf(queryA), fieldsOf(queryB), report('query'));
  compareHeaders(a, b, 'request', out);
  compareBodies(a, b, 'request', out);
  if (a.state === 'pending' || b.state === 'pending') {
    out.notes.push('one call is still running, so the answers are not compared');
    return out;
  }
  report('status')('', ending(a), ending(b));
  // A call without an answer has no headers to miss.
  if (a.status !== undefined && b.status !== undefined) {
    compareHeaders(a, b, 'response', out);
    compareBodies(a, b, 'response', out);
  }
  return out;
}

/** A part of a path that names one thing of many: `/users/42`, `/orders/<uuid>`. */
export const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24,})$/i;

const withoutIds = (url: string) =>
  url
    .split('/')
    .map((part) => (ID_SEGMENT.test(part) ? '*' : part))
    .join('/');

type Comparable = Entry & { gql?: string[] };

const operations = (e: Comparable) => (e.gql ?? graphqlFields(e).gql ?? []).join();

/** The other calls to the same endpoint, whatever the ids in the path: the oldest first. */
export function comparable<T extends Comparable>(entries: readonly T[], to: T): T[] {
  if (to.source === 'inbound') return [];
  const endpoint = withoutIds(splitUrl(to.url)[0]);
  const wanted = operations(to);
  return entries.filter(
    (e) =>
      e.id !== to.id &&
      e.method === to.method &&
      e.source !== 'inbound' &&
      withoutIds(splitUrl(e.url)[0]) === endpoint &&
      operations(e) === wanted
  );
}

/** Whether the backend itself gave a good answer. */
function wentWell(e: Comparable): boolean {
  const status = statusOf(e) ?? 0;
  if (e.state !== 'done' || status < 200 || status >= 400 || e.source === 'cache') return false;
  if (e.mocked && e.mockAction !== 'delay') return false;
  return !graphqlFields(e).gqlErrors?.length;
}

/**
 * The call to hold a failed one against: of those that went well the last one
 * before it, or else the first one after it. One with the same ids comes first.
 */
export function lastGood<T extends Comparable>(entries: readonly T[], to: T): T | undefined {
  const good = comparable(entries, to).filter(wentWell);
  const [path] = splitUrl(to.url);
  const same = good.filter((e) => splitUrl(e.url)[0] === path);
  const at = startedAt(to);
  const inOrder = (same.length ? same : good).sort((a, b) => startedAt(a) - startedAt(b));
  return inOrder.filter((e) => startedAt(e) <= at).pop() ?? inOrder[0];
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Two long values cut to `max` characters, from shortly before where they part. */
export function excerpt(before: string | undefined, after: string | undefined, max: number): [string | undefined, string | undefined] {
  let from = 0;
  if (before !== undefined && after !== undefined && Math.max(before.length, after.length) > max) {
    while (from < before.length && before[from] === after[from]) from++;
    from = Math.max(0, from - Math.floor(max / 3));
  }
  const cut = (text: string | undefined) =>
    text === undefined ? undefined : `${from ? '…' : ''}${text.slice(from, from + max)}${text.length > from + max ? '…' : ''}`;
  return [cut(before), cut(after)];
}

const MAX_VALUE = 300;

/** The comparison as text, for an issue, a chat or an agent. */
export function comparisonText(a: Entry, b: Entry, { differences, quiet, hidden, notes, more }: Comparison = compareCalls(a, b)): string {
  const seconds = Math.round((startedAt(b) - startedAt(a)) / 1000);
  const say = (value: string | undefined) => value?.replace(/\r?\n/g, '\\n') ?? '(none)';
  const lines = differences.map(({ part, name, before, after }) => {
    const [from, to] = excerpt(before, after, MAX_VALUE);
    return `- ${part}${name && ` ${name}`}: ${say(from)} -> ${say(to)}`;
  });
  return [
    'Two calls compared, as first -> second. What differs is not always the cause.',
    `first: ${a.method} ${a.url}, ${ending(a)}, id ${a.id}`,
    `second: ${b.method} ${b.url}, ${ending(b)}, id ${b.id}, ${Math.abs(seconds)} s ${seconds < 0 ? 'earlier' : 'later'}`,
    '',
    ...(lines.length ? lines : ['No differences found.']),
    ...(more ? [`- ${more} more in the bodies`] : []),
    ...(hidden.length ? [`Hidden at capture, so these may differ: ${hidden.join(', ')}`] : []),
    ...(quiet.length ? [`Left out, as they differ with every call: ${quiet.join(', ')}`] : []),
    ...notes.map((note) => `Note: ${note}`),
  ].join('\n');
}
