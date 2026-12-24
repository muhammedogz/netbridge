/**
 * Which mock rule applies to a call. A file of its own, that runs nothing when
 * it is loaded: a phone gets it too (see phone.ts), and has less than Node.
 */
import type { MockAction, MockRule } from './protocol';

const patterns = new Map<string, RegExp>();

/** The url pattern as a RegExp: `*` is a wildcard, the rest is literal. */
function urlPattern(pattern: string): RegExp {
  let re = patterns.get(pattern);
  if (!re) {
    const escaped = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
    re = new RegExp(`^${escaped.join('.*')}$`, 'i');
    if (patterns.size > 200) patterns.clear();
    patterns.set(pattern, re);
  }
  return re;
}

/**
 * True when `rule` applies to a call. A pattern without `*` matches a
 * substring, unless the rule is `exact`.
 */
export function mockMatches(rule: MockRule, method: string, url: string): boolean {
  if (!rule.enabled || !rule.url) return false;
  if (rule.method && rule.method !== method.toUpperCase()) return false;
  if (rule.exact) return url === rule.url;
  if (!rule.url.includes('*')) return url.toLowerCase().includes(rule.url.toLowerCase());
  return urlPattern(rule.url).test(url);
}

/** What a rule does to the calls it matches. */
export function mockAction(rule: MockRule): MockAction {
  return rule.fail ? 'fail' : rule.response ? 'response' : 'delay';
}

/** The first enabled rule that applies to a call. */
export function findMock(rules: readonly MockRule[], method: string, url: string): MockRule | undefined {
  for (const rule of rules) if (mockMatches(rule, method, url)) return rule;
  return undefined;
}
