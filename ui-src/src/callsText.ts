/** An inbound request with the calls it made, as text to paste: for a person, or as a briefing for an AI agent. */
import { codePlace, startedAt } from '../../src/protocol';
import { callsOf, failedAlone, findings } from './findings';
import { isFailed } from './filter';
import { formatRequestMarkdown, fullStatus } from './lib';
import { counted } from './names';
import { type Tree, madeAt } from './tree';
import type { CapturedRequest } from './types';

const took = (r: CapturedRequest) => (r.durationMs == null ? 'still running' : `${r.durationMs} ms`);

const outcome = (r: CapturedRequest) =>
  [r.state === 'error' ? `failed: ${r.error || 'no answer'}` : fullStatus(r), r.cache && 'from a cache', r.mocked && 'by a mock rule'].filter(Boolean).join(', ');

/** The request, what is worth a look, and a line for each call with when it started. */
export function requestWithCalls(r: CapturedRequest, tree: Tree): string {
  const calls = callsOf(r, tree);
  const lines = calls.map((c) => {
    const line = madeAt(c, tree);
    const start = Math.max(0, Math.round(startedAt(c) - startedAt(r)));
    return `- ${c.method} ${c.url}: ${outcome(c)}, ${took(c)}, started at ${start} ms${line ? `, from ${codePlace(line)}` : ''}`;
  });
  const notes = [counted(calls.length, 'call'), ...findings(r, tree).map((f) => f.text)];
  return [`${r.method} ${r.url}`, `${outcome(r)}, ${took(r)}`, '', `${notes.join(', ')}:`, ...lines, ''].join('\n');
}

/** Failed calls to add in full: enough to see what went wrong. */
const IN_FULL = 5;

function task(r: CapturedRequest, tree: Tree, failed: number): string {
  if (failedAlone(r, tree)) return 'The request failed although each call it made succeeded. Find out what in my own code made it fail.';
  if (failed > 0) return 'Explain why the failed calls failed, what that did to the request, and how to fix it.';
  if (isFailed(r)) return 'Explain why the request failed.';
  if (findings(r, tree).length > 0)
    return 'Look for calls that wait for another one without needing its answer, and for calls made more than once. Show me how to change that.';
  return 'Review the calls that this request makes for anything worth improving.';
}

/** The same with the failed calls in full and a task, for an AI agent. */
export function requestPrompt(r: CapturedRequest, tree: Tree): string {
  const failed = callsOf(r, tree).filter(isFailed);
  return [
    'Below is one request that my server answered, and the outbound calls it made for it, captured by netbridge. Start times count from the start of the request.',
    '---',
    requestWithCalls(r, tree).trimEnd(),
    ...failed.slice(0, IN_FULL).map((c) => `## A call that failed\n\n${formatRequestMarkdown(c, true).trimEnd()}`),
    '---',
    `## Your task\n\n${task(r, tree, failed.length)}`,
  ].join('\n\n');
}
