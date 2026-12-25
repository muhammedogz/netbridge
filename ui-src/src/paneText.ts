/** The words of the detail pane, apart from how they are drawn. */
import { isHttp2, noBody, startedAt, statusName, statusOf, statusReason, tokenTiming } from '../../src/protocol';
import type { FoundToken } from './components/Tokens';
import { fmtBytes, fmtClock } from './lib';
import { counted } from './names';
import type { CapturedRequest } from './types';

export interface Outcome {
  /** What stands in a status column: `404`, `NOT_FOUND`, `ERR`, `…`. */
  code: string;
  text: string;
  /** Empty for what needs no attention. */
  tone: '' | 'warn' | 'err' | 'wait';
}

/** How a call went. */
export function outcome(r: CapturedRequest): Outcome {
  const name = statusName(r);
  const reason = statusReason(r);
  if (r.state === 'error') {
    if (r.grpc) return { code: name, text: reason, tone: 'err' };
    return { code: 'ERR', text: name ? `broke off after ${name}` : 'No response', tone: 'err' };
  }
  if (r.state === 'pending') {
    return name ? { code: name, text: 'body still arriving', tone: 'wait' } : { code: '…', text: 'no answer yet', tone: 'wait' };
  }
  const status = statusOf(r) ?? 0;
  const errors = r.gqlErrors && `with ${counted(r.gqlErrors.length, 'GraphQL error')}`;
  return {
    code: name || '?',
    text: [reason, errors, r.cancelled && 'cut short'].filter(Boolean).join(', '),
    tone: status >= 500 || errors ? 'err' : status >= 400 ? 'warn' : '',
  };
}

/** Why a call has no whole response, or for gRPC what its code and message say. Empty when there is one. */
export function failureText(r: CapturedRequest): string {
  const grpc = r.grpc?.code ? [statusName(r), statusReason(r)].filter(Boolean).join(': ') : '';
  if (r.state !== 'error') return r.state === 'done' ? grpc : '';
  // The client puts the code and the message into its error as well.
  if (grpc && (!r.error || r.error.includes(statusReason(r)))) return r.error || grpc;
  return [grpc, r.error || 'The request failed.'].filter(Boolean).join('\n');
}

/** A text as a sentence of its own. */
export const sentence = (text: string) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}.`;

/** `129 ms waiting, 1 ms body`; empty when nothing is known of it. */
export function timingText({ state, ttfbMs, durationMs }: CapturedRequest): string {
  if (ttfbMs == null) return '';
  const body = durationMs != null ? `${Math.max(0, durationMs - ttfbMs)} ms body` : state === 'pending' ? 'body still arriving' : '';
  return [`${ttfbMs} ms waiting`, body].filter(Boolean).join(', ');
}

/** The same, and how big the body was: `153 ms waiting, 7 ms body, 1.2 KB`. */
export const receivedText = (r: CapturedRequest) => [timingText(r), r.size ? fmtBytes(r.size) : ''].filter(Boolean).join(', ');

/** `24 pieces, 3.4 KB, the first after 80 ms, the last after 840 ms`. */
export function piecesText(r: CapturedRequest): string {
  const chunks = r.resChunks;
  if (!chunks?.length) return '';
  // What netbridge has from the gRPC client itself is whole messages.
  const word = r.source === 'grpc' && r.resBodyEncoding !== 'base64' ? 'message' : 'piece';
  const bytes = chunks.reduce((sum, [, b]) => sum + b, 0);
  const span = chunks.length > 1 ? `the first after ${chunks[0][0]} ms, the last after ${chunks[chunks.length - 1][0]} ms` : `after ${chunks[0][0]} ms`;
  return `${counted(r.resPieces ?? chunks.length, word)}, ${fmtBytes(bytes)}, ${span}`;
}

/** `9 headers`, `1 response header`; empty for none. */
export function headersLabel(headers: Record<string, string> | undefined, word = 'header'): string {
  const n = Object.keys(headers ?? {}).length;
  return n ? counted(n, word) : '';
}

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
};

/** The query parameters of a call, decoded and in the order they were sent. What can't be decoded stays as it is. */
export function queryParams({ url, source, grpc }: Pick<CapturedRequest, 'url' | 'source' | 'grpc'>): [name: string, value: string][] {
  const query = source === 'grpc' || grpc ? undefined : url.split('#', 1)[0].match(/\?(.*)$/s)?.[1];
  return (query ?? '')
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf('=');
      return at < 0 ? [decoded(pair), ''] : [decoded(pair.slice(0, at)), decoded(pair.slice(at + 1))];
    });
}

/** Whether they are few and short enough to be read without asking for them. */
export const isHandful = (params: readonly (readonly [string, string])[]) => params.length <= 8 && params.flat().join('').length <= 600;

/** What stands where a body would. */
export function noBodyText(r: CapturedRequest, side: 'request' | 'response'): string {
  if (side === 'response') {
    if (r.state === 'pending') return r.status === undefined ? 'No answer yet.' : 'The body is still arriving.';
    if (r.state === 'error') return r.status === undefined ? 'No response came back.' : 'It broke off before any of the body came.';
  }
  return noBody(r, side) === '(none)' ? 'No body.' : 'The body was not captured.';
}

/** Where a call stands among those of its request: `5 of 6`. Empty for an only one. */
export function positionText(r: CapturedRequest, calls: readonly CapturedRequest[]): string {
  const at = calls.findIndex((c) => c.id === r.id);
  return at < 0 || calls.length < 2 ? '' : `${at + 1} of ${calls.length}`;
}

/** What made the call, and when: `fetch, HTTP/2, pid 4211, started 12:03:04.123`. */
export function originText(r: CapturedRequest): string {
  const http2 = isHttp2(r) && r.source !== 'http2';
  return [r.source, http2 && 'HTTP/2', r.pid != null && `pid ${r.pid}`, `started ${fmtClock(startedAt(r))}`].filter(Boolean).join(', ');
}

/** `Bearer token expired 12 min before this call`, `access_token, valid for 60 min more at the time of this call`. */
export function tokenTitle(t: FoundToken, at: number): { text: string; bad: boolean } {
  const [header, scheme] = t.where.split(': ');
  const name = scheme ? `${scheme} token` : header === 'dpop' ? 'DPoP proof' : /token/i.test(header) ? header : `${header} token`;
  const timing = tokenTiming(t.claims, at);
  return { text: timing ? `${name}${timing.bad ? ' ' : ', '}${timing.text}` : name, bad: !!timing?.bad };
}
