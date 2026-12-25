/**
 * What there is to say about the calls that one request made: how many waited
 * for each other, and which went out more than once. The list has the short
 * form, the detail pane explains it.
 */
import { hidesAsker, startedAt, statusName, statusOf, stepOfEach } from '../../src/protocol';
import { isFailed } from './filter';
import { callName, counted, times } from './names';
import { type Tree, placesOfAll } from './tree';
import type { CapturedRequest } from './types';

export interface Finding {
  kind: 'failed' | 'sequence' | 'repeated';
  /** `3 in sequence`, `me called twice`. */
  text: string;
  /** The calls it is about. */
  calls: readonly CapturedRequest[];
}

/** The calls a request made, in the order they started. */
export function callsOf(request: CapturedRequest, tree: Tree): CapturedRequest[] {
  return [...(tree.children.get(request.id) ?? [])].sort((a, b) => startedAt(a) - startedAt(b));
}

/** The groups of equal calls among `calls`. */
function repeatedIn(calls: readonly CapturedRequest[], tree: Tree): CapturedRequest[][] {
  return [...new Set(calls.map((c) => tree.repeats.get(c.id)).filter((same) => same !== undefined))];
}

/** What could make a request faster: `3 in sequence`, `me called twice`. Failed calls are failedCalls(). */
export function findings(request: CapturedRequest, tree: Tree): Finding[] {
  const calls = tree.children.get(request.id) ?? [];
  const steps = stepOfEach(calls);
  const count = Math.max(0, ...steps.values());
  const groups = repeatedIn(calls, tree);
  const out: Finding[] = [];
  if (count > 1) out.push({ kind: 'sequence', text: `${count} in sequence`, calls: [...steps.keys()] });
  if (groups.length > 0) {
    const name = callName(groups[0][0]);
    const text = groups.length === 1 ? `${name} called ${times(groups[0].length)}` : `${name} and ${groups.length - 1} more repeated`;
    out.push({ kind: 'repeated', text, calls: groups.flat() });
  }
  return out;
}

/** The calls of a request that failed: `1 failed`. */
export function failedCalls(request: CapturedRequest, tree: Tree): Finding | null {
  const calls = callsOf(request, tree).filter(isFailed);
  return calls.length > 0 ? { kind: 'failed', text: `${calls.length} failed`, calls } : null;
}

/** A request that failed although all of its calls went well: the cause is in the app. */
export function failedAlone(request: CapturedRequest, tree: Tree): string {
  const calls = tree.children.get(request.id) ?? [];
  // Of a call that left the buffer nobody knows how it went, and one that waits for a paused list may have failed.
  if (calls.length === 0 || request.callsDropped || request.callsWait || !isFailed(request) || calls.some((c) => c.state === 'pending' || isFailed(c))) return '';
  const answer = statusOf(request) === undefined ? 'Failed' : `Answered ${statusName(request)}`;
  return `${answer}, but ${calls.length === 1 ? 'its call' : `all ${calls.length} calls`} succeeded: look in your own code`;
}

/** How long each step took, in ms: from the start of its first call to the end of its last. */
export function stepWaits(calls: readonly CapturedRequest[], now: number): number[] {
  const spans: { start: number; end: number }[] = [];
  for (const [c, step] of stepOfEach(calls)) {
    const start = startedAt(c);
    const end = c.state === 'pending' ? now : start + (c.durationMs ?? 0);
    const span = spans[step - 1];
    if (span) span.end = Math.max(span.end, end);
    else spans.push({ start, end });
  }
  return spans.map(({ start, end }) => Math.max(0, Math.round(end - start)));
}

/** Up to this many waits are added up one by one, and as many calls named. */
const NAMED = 6;

const andMore = (all: string[], joint: string) =>
  all.length > NAMED ? `${all.slice(0, NAMED).join(joint)}${joint}and ${all.length - NAMED} more` : all.join(joint);

function sequenceText(calls: readonly CapturedRequest[], now: number): string {
  const waits = stepWaits(calls, now);
  const all = waits.reduce((a, b) => a + b, 0);
  const longest = Math.max(...waits);
  const sum = waits.length > NAMED ? `${all} ms together, the longest ${longest} ms` : `${waits.join(' + ')} ms`;
  return (
    `${waits.length} waits in a row${calls.some((c) => c.state === 'pending') ? ' so far' : ''}: ${sum}. ` +
    "A call that doesn't need the answer before it can start earlier; netbridge can't know which ones do. " +
    `If none did, the calls would take about ${longest} ms and not ${all}.`
  );
}

/** Whether a call only reads, as far as that can be told: a gRPC call or a plain POST may do either. */
export function onlyReads(r: CapturedRequest): boolean {
  const method = r.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return true;
  // A PUT can have a field `query` of its own, such as a saved search.
  if (method !== 'POST') return false;
  // One sent by its hash counts as a query in `gql` even if it is a mutation: its text isn't there.
  return !!r.gql?.length && r.gql.every((op) => op.startsWith('query ')) && !r.reqBody?.includes('"persistedQuery"');
}

function repeatedText(calls: readonly CapturedRequest[], tree: Tree): string {
  const groups = repeatedIn(calls, tree).map((same) => {
    const places = placesOfAll(same, tree).map((place) => `\`${place}\``);
    const from = places.length === 0 ? '' : ` from ${places.length === 1 ? 'one line, ' : ''}${places.join(' and ')}`;
    return `\`${callName(same[0])}\` ${times(same.length)}${from}`;
  });
  const reads = calls.filter(onlyReads);
  // With both kinds, each sentence says which one it is about.
  const mixed = reads.length > 0 && reads.length < calls.length;
  return [
    `Same method, url and body: ${andMore(groups, '; ')}.`,
    reads.length > 0 &&
      `${mixed ? 'For those that only read, one' : 'One'} call could do, with its answer shared, unless the code needs a fresh answer each time.`,
    reads.length < calls.length &&
      `${mixed ? 'The others' : 'These calls'} may change something each time, so sending them again can be meant. If it isn't, look for a retry, or code that runs twice.`,
    calls.some(hidesAsker) && 'Header values that are hidden here could differ.',
  ]
    .filter(Boolean)
    .join(' ');
}

function failureText(c: CapturedRequest): string {
  const name = `\`${callName(c)}\``;
  const errors = c.gqlErrors ? ` with ${counted(c.gqlErrors.length, 'GraphQL error')}` : '';
  if (c.state !== 'error' || (c.grpc && !c.error)) return `${name} answered ${statusName(c)}${errors}`;
  const why = c.error ? ` (${c.error})` : '';
  return c.status === undefined ? `${name} got no answer${why}` : `${name} answered ${c.status}, then broke off${why}`;
}

/** What a click on a finding says. Names and lines of code are in backticks. */
export function explain({ kind, calls }: Finding, tree: Tree, now = Date.now()): string {
  if (kind === 'sequence') return sequenceText(calls, now);
  if (kind === 'repeated') return repeatedText(calls, tree);
  return `${andMore(calls.map(failureText), ', ')}.`;
}
