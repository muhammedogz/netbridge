/**
 * A captured call as a test double: an MSW handler or a nock scope that
 * answers like the real backend did. Pasted into a test, it replays the
 * exact status, headers and body the app got.
 */
import { losslessJson } from '../../src/json';
import { REDACTED, hasRedacted } from '../../src/protocol';
import { utf8Headers } from './lib';
import type { CapturedRequest } from './types';

// Headers that describe the captured wire bytes rather than the body the
// double will send (the libraries compute them), plus the per-response date.
const SKIP_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'date']);

function responseHeaders(r: CapturedRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(utf8Headers(r.resHeaders, r.resBodyCharset))) {
    const key = k.toLowerCase();
    if (!SKIP_HEADERS.has(key) && !v.includes(REDACTED)) out[key] = v;
  }
  return out;
}

/**
 * A response body declared as JSON, parsed; undefined when it isn't, or when
 * writing it as a literal would change it (a 64-bit id, a repeated key).
 */
function jsonAnswer(r: CapturedRequest): unknown {
  if (!r.resBody || r.resBodyEncoding === 'base64' || !/\bjson\b/i.test(r.resHeaders?.['content-type'] ?? '')) return undefined;
  return losslessJson(r.resBody);
}

/**
 * A JS literal for a value: on one line when it is short, otherwise spread
 * over lines indented to sit at `indent` inside the generated code.
 */
function literal(value: unknown, indent: string): string {
  const oneLine = JSON.stringify(value, null, 1).replace(/\n\s*/g, ' ');
  if (oneLine.length <= 72) return oneLine;
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);
}

function splitUrl(url: string): { origin: string; path: string; query: [string, string][] } {
  try {
    const u = new URL(url);
    return { origin: u.origin, path: u.pathname, query: [...u.searchParams] };
  } catch {
    return { origin: url, path: '/', query: [] };
  }
}

function notes(r: CapturedRequest): string[] {
  const out: string[] = [];
  if (r.resBodyTruncated) out.push('// the captured body was truncated: this answers with its first part only');
  if (r.cancelled) out.push('// the app stopped reading early: this answers with the part that had arrived');
  if (r.state === 'pending') out.push(`// ${r.status == null ? 'no answer had come in' : 'the body was still arriving'} when this was copied`);
  if (r.state === 'error' && r.status != null) out.push(`// the real answer began with status ${r.status} and then broke off`);
  if (hasRedacted(r.resHeaders)) out.push('// redacted response headers are left out');
  return out;
}

const MSW_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

/** What the handler matches: the url without its query, as a RegExp when MSW would read parts of the path as a pattern. */
function mswMatcher(origin: string, path: string): string {
  if (!/[():*+?{}\\]/.test(path)) return JSON.stringify(origin + path);
  return `/^${(origin + path).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$/`;
}

/** An MSW (v2) request handler answering like the captured response. */
export function formatMswHandler(r: CapturedRequest): string {
  const method = (r.method || 'GET').toLowerCase();
  const fn = MSW_METHODS.has(method) ? method : 'all';
  const { origin, path, query } = splitUrl(r.url);
  const silent = r.state === 'pending' && r.status == null;
  const lines = [`import { ${silent ? 'delay, http' : 'http, HttpResponse'} } from 'msw';`, ''];
  // MSW matches the path alone; it ignores the query string.
  if (query.length) lines.push(`// captured with ?${new URLSearchParams(query)}: MSW matches the path only`);
  lines.push(...notes(r));

  let answer: string;
  if (silent) {
    answer = "delay('infinite')";
  } else if (r.state === 'error') {
    answer = 'HttpResponse.error()';
  } else {
    const status = r.status ?? 200;
    const json = jsonAnswer(r);
    const headers = responseHeaders(r);
    // HttpResponse.json() declares this one itself.
    if (json !== undefined && headers['content-type'] === 'application/json') delete headers['content-type'];
    const init: string[] = [];
    if (status !== 200) init.push(`status: ${status}`);
    if (Object.keys(headers).length) init.push(`headers: ${literal(headers, '  ')}`);
    const initArg = init.length ? `, { ${init.join(', ')} }` : '';
    if (json !== undefined) {
      answer = `HttpResponse.json(${literal(json, '  ')}${initArg})`;
    } else if (r.resBody && r.resBodyEncoding === 'base64') {
      answer = `new HttpResponse(Uint8Array.from(atob(${JSON.stringify(r.resBody)}), (c) => c.charCodeAt(0))${initArg})`;
    } else {
      answer = `new HttpResponse(${r.resBody ? JSON.stringify(r.resBody) : 'null'}${initArg})`;
    }
  }
  lines.push(`export const handler = http.${fn}(${mswMatcher(origin, path)}, () =>`, `  ${answer}`, ');');
  return lines.join('\n');
}

/** A nock scope answering like the captured response, once. */
export function formatNock(r: CapturedRequest): string {
  const method = (r.method || 'GET').toLowerCase();
  const { origin, path, query } = splitUrl(r.url);
  const lines = ["import nock from 'nock';", ''];
  lines.push(...notes(r));

  // Match the request body when it was JSON, so a changed payload fails loudly.
  const sent = r.reqBody && r.reqBodyEncoding !== 'base64' ? losslessJson(r.reqBody) : undefined;
  const bodyArg = sent && typeof sent === 'object' ? `, ${literal(sent, '  ')}` : '';
  const intercept =
    method === 'get' || method === 'head' || method === 'delete' || method === 'options'
      ? `.${method}(${JSON.stringify(path)})`
      : ['post', 'put', 'patch'].includes(method)
        ? `.${method}(${JSON.stringify(path)}${bodyArg})`
        : `.intercept(${JSON.stringify(path)}, ${JSON.stringify(r.method)})`;

  const chain = [`nock(${JSON.stringify(origin)})`, `  ${intercept}`];
  if (query.length) {
    const q = new Map<string, string[]>();
    for (const [k, v] of query) q.set(k, [...(q.get(k) ?? []), v]);
    const params = Object.fromEntries([...q].map(([k, values]) => [k, values.length > 1 ? values : values[0]]));
    chain.push(`  .query(${literal(params, '  ')})`);
  }

  if (r.state === 'pending' && r.status == null) {
    chain.push('  .delay(2 ** 31 - 1)', '  .reply(200);');
  } else if (r.state === 'error') {
    chain.push(`  .replyWithError(${JSON.stringify(r.error ?? 'network error')});`);
  } else {
    const json = jsonAnswer(r);
    const headers = responseHeaders(r);
    const body =
      r.resBody && r.resBodyEncoding === 'base64'
        ? `Buffer.from(${JSON.stringify(r.resBody)}, 'base64')`
        : // nock sends a string as it is, so a lone JSON string needs its quotes.
          json && typeof json === 'object'
          ? literal(json, '  ')
          : JSON.stringify(r.resBody ?? '');
    const headerArg = Object.keys(headers).length ? `, ${literal(headers, '  ')}` : '';
    chain.push(`  .reply(${r.status ?? 200}, ${body}${headerArg});`);
  }
  lines.push(chain.join('\n'));
  return lines.join('\n');
}
