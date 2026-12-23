/**
 * Calls made through undici's own API (`undici.request`, `Client`, `Pool`,
 * undici's `fetch`) never touch globalThis.fetch or the http module. undici
 * reports every request on diagnostics channels, so this listens there.
 *
 * Node's built-in fetch is undici too and reports on the same channels. The
 * fetch wrapper marks its calls (see context.ts): they are only noted here,
 * for the redirects they followed.
 *
 * Response bodies arrive on `undici:request:bodyChunkReceived`, which undici
 * publishes from 7.x on. With an older undici the entry has headers, status
 * and timing but no response body.
 */
import * as dc from 'diagnostics_channel';
import { processEnded, tokensInHeaders } from '../protocol';
import type { Hop, NetbridgeEvent } from '../protocol';
import { callSite } from './callsite';
import { now } from './clock';
import { type FetchCall, currentFetch, currentParent } from './context';
import {
  BodyCollector,
  ChunkTimeline,
  announceSlowBody,
  asRequestBody,
  asResponseBody,
  chunkSize,
  emit,
  errorText,
  isOwnTraffic,
  nextId,
  parseHeaderBlock,
  sanitizeHeaders,
} from './shared';
import { atExit } from './transport';

interface State {
  base: Pick<NetbridgeEvent, 'id' | 'pid' | 'source' | 'method' | 'url'>;
  start: number;
  /** Body given up front (a string or bytes); chunks sent are then ignored. */
  bodyKnown: boolean;
  sent: BodyCollector;
  sentType: string;
  received: BodyCollector;
  answered: Partial<NetbridgeEvent>;
  timeline: ChunkTimeline;
  cancelAnnounce?: () => void;
  /** Undoes the atExit() of this call. */
  forget: () => void;
}

const states = new WeakMap<object, State>();
/** Requests of the fetch wrapper's calls. */
const hops = new WeakMap<object, Hop>();
/** Those of them whose body is recorded from here. */
const bodies = new WeakMap<object, FetchCall['sent']>();

/**
 * undici's header shapes: a flat [name, value, ...] array of strings or
 * Buffers (6.x and later), or a raw `name: value\r\n` block (5.x).
 */
function parseHeaders(raw: unknown): Record<string, string> {
  if (typeof raw === 'string') return parseHeaderBlock(raw);
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = String(raw[i]).toLowerCase();
      const value = String(raw[i + 1]);
      out[name] = name in out ? `${out[name]}, ${value}` : value;
    }
  }
  return out;
}

function onCreate(message: { request: any }): void {
  // A request that had to wait for a free connection is created when another
  // one is done, in that one's context. undici's handler remembers its own.
  const { request } = message;
  const key = Object.getOwnPropertySymbols(request).find((s) => s.description === 'handler');
  const handler = key && request[key];
  if (typeof handler?.runInAsyncScope === 'function') handler.runInAsyncScope(created, undefined, request);
  else created(request);
}

function created(request: any): void {
  const url = `${String(request.origin).replace(/\/$/, '')}${request.path}`;
  const method = String(request.method || 'GET').toUpperCase();
  const call = currentFetch();
  if (call) {
    const hop: Hop = { method, url };
    // A redirect can have the same body sent once more.
    if (!call.hops.length) bodies.set(request, call.sent);
    call.hops.push(hop);
    hops.set(request, hop);
    return;
  }
  if (!url.startsWith('http') || isOwnTraffic(url)) return;
  // WebSocket handshakes and proxy tunnels never complete like a request.
  if (request.upgrade || method === 'CONNECT') return;
  const start = now();
  const headers = parseHeaders(request.headers);
  const state: State = {
    base: { id: nextId(), pid: process.pid, source: 'undici', method, url },
    start,
    bodyKnown: false,
    sent: new BodyCollector(),
    sentType: headers['content-type'] ?? '',
    received: new BodyCollector(),
    answered: {},
    timeline: new ChunkTimeline(start),
    forget: atExit(() => finish(request, state, processEnded(state.answered))),
  };
  if (typeof request.body === 'string' || request.body instanceof Uint8Array) {
    state.sent.push(request.body);
    state.bodyKnown = true;
  }
  states.set(request, state);
  emit({
    ...state.base,
    phase: 'start',
    ts: start,
    parentId: currentParent(),
    stack: callSite()(),
    reqHeaders: sanitizeHeaders(headers),
    reqTokens: tokensInHeaders(headers),
    ...(state.bodyKnown ? asRequestBody(state.sent.read('', state.sentType)) : {}),
  });
}

function finish(request: object, state: State, last: Pick<NetbridgeEvent, 'phase' | 'error' | 'cancelled'>): void {
  states.delete(request);
  state.forget();
  state.cancelAnnounce?.();
  const { base, start, answered } = state;
  const ts = now();
  const resHeaders = answered.resHeaders ?? {};
  emit({
    ...base,
    ts,
    durationMs: ts - start,
    ...(state.bodyKnown ? {} : asRequestBody(state.sent.read('', state.sentType))),
    ...answered,
    ...asResponseBody(state.received.read(resHeaders['content-encoding'], resHeaders['content-type'])),
    ...state.timeline.fields(),
    ...last,
  });
}

// Held here: on older Node a channel nobody references can be collected,
// taking its subscribers with it.
const channels: dc.Channel[] = [];

function subscribe(name: string, handler: (message: any) => void): void {
  const channel = dc.channel(name);
  channels.push(channel);
  channel.subscribe((message: unknown) => {
    try {
      handler(message);
    } catch {
      /* never break the host app */
    }
  });
}

export function patchUndici(): void {
  subscribe('undici:request:create', onCreate);
  subscribe('undici:request:bodyChunkSent', ({ request, chunk }) => {
    bodies.get(request)?.add(chunk);
    const state = states.get(request);
    if (state && !state.bodyKnown) state.sent.push(chunk);
  });
  subscribe('undici:request:bodySent', ({ request }) => bodies.get(request)?.end());
  subscribe('undici:request:headers', ({ request, response }) => {
    const hop = hops.get(request);
    if (hop) hop.status = response.statusCode;
    const state = states.get(request);
    if (!state) return;
    state.answered = {
      status: response.statusCode,
      statusText: response.statusText,
      resHeaders: sanitizeHeaders(parseHeaders(response.headers)),
      ttfbMs: now() - state.start,
    };
    state.cancelAnnounce = announceSlowBody({ ...state.base, phase: 'response', ts: state.start, ...state.answered });
  });
  subscribe('undici:request:bodyChunkReceived', ({ request, chunk }) => {
    const state = states.get(request);
    if (!state) return;
    state.timeline.add(chunkSize(chunk));
    state.received.push(chunk);
  });
  subscribe('undici:request:trailers', ({ request }) => {
    const state = states.get(request);
    if (state) finish(request, state, { phase: 'end' });
  });
  subscribe('undici:request:error', ({ request, error }) => {
    const state = states.get(request);
    if (!state) return;
    // The app had its answer, and let go of the rest.
    const gone = state.answered.status !== undefined && (error?.code === 'UND_ERR_ABORTED' || error?.name === 'AbortError');
    finish(request, state, gone ? { phase: 'end', cancelled: true } : { phase: 'error', error: errorText(error) });
  });
}
