/**
 * Request correlation. AsyncLocalStorage follows an inbound request's handler
 * through awaits, timers and promise chains, so an outbound call made while
 * handling it can name it as its parent, with no help from the app.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { CodeLine, Hop } from '../protocol';
import { now } from './clock';

export interface InboundContext {
  id: string;
  /** Records the inbound entry; called on its first outbound call. */
  open(): void;
  /** When the response closed, then pushed forward by each call made after it. */
  idleSince?: number;
  /** What a handler of Bun.serve() or Deno.serve() was given. */
  request?: Request;
}

/**
 * Work that follows the response (Next's after(), a log flush) still belongs
 * to the request. A call made this long after the response and the request's
 * previous call does not: it comes from a timer the request merely happened
 * to schedule, such as an OpenTelemetry batch export, which would otherwise
 * be pinned to whichever request first started it.
 */
export const AFTER_RESPONSE_GRACE_MS = 2000;

const inbound = new AsyncLocalStorage<InboundContext>();

export function runInbound<T>(ctx: InboundContext, fn: () => T): T {
  return inbound.run(ctx, fn);
}

/** The Request being handled here, if there is one. */
export function currentRequest(): Request | undefined {
  return inbound.getStore()?.request;
}

/** Id of the inbound request being handled here, if any. */
export function currentParent(): string | undefined {
  const ctx = inbound.getStore();
  if (!ctx) return undefined;
  if (ctx.idleSince !== undefined) {
    const at = now();
    if (at - ctx.idleSince > AFTER_RESPONSE_GRACE_MS) return undefined;
    ctx.idleSince = at;
  }
  try {
    ctx.open();
  } catch {
    return undefined; // a request that is over, and can't be read anymore
  }
  return ctx.id;
}

/**
 * One call of the fetch wrapper. Node's fetch is built on undici, so its
 * requests also show up on undici's diagnostics channels: the listener there
 * notes them here, one per redirect, instead of recording them twice.
 */
export interface FetchCall {
  hops: Hop[];
  /** Takes the body as it is sent, when nothing else is to see it. */
  sent?: { add(chunk: unknown): void; end(): void };
}

const inFetch = new AsyncLocalStorage<FetchCall>();

export function runInFetch<T>(call: FetchCall, fn: () => T): T {
  return inFetch.run(call, fn);
}

/** For code of the app's that runs while fetch works, such as a generator that makes the body. */
export function outsideFetch<T>(fn: () => T): T {
  return inFetch.exit(fn);
}

export function currentFetch(): FetchCall | undefined {
  return inFetch.getStore();
}

/**
 * One call of the fetch that Next.js puts over ours (see cached.ts). Ours is
 * asked only when Next.js has no answer of its own, and by then the app's
 * lines are gone from the stack.
 */
export interface CallAbove {
  url: string;
  stack: () => CodeLine[] | undefined;
  /** Next.js has asked for the answer below, and that call is over. */
  passed?: boolean;
  /** What it failed with. */
  error?: unknown;
  /** It is in the list: as a call of ours, or as one that Next.js answered. */
  recorded?: boolean;
  /** The call this one was made during, such as by a cache that is kept behind an API. */
  during?: CallAbove;
}

const above = new AsyncLocalStorage<CallAbove>();

export function newCallAbove(url: string, stack: CallAbove['stack']): CallAbove {
  return { url, stack, during: above.getStore() };
}

export function runAbove<T>(call: CallAbove, fn: () => T): T {
  return above.run(call, fn);
}

/** The calls above that `url` is asked for by, the closest first: more than one when Next.js is wrapped twice. */
export function callsAbove(url: string): CallAbove[] {
  const calls: CallAbove[] = [];
  for (let call = above.getStore(); call; call = call.during) if (call.url === url) calls.push(call);
  return calls;
}

/** What these asked for is over. `recorded`: there is an entry for it in the list. */
export function cameBack(calls: CallAbove[], recorded: boolean, error?: unknown): void {
  for (const call of calls) {
    call.passed = true;
    call.error = error;
    call.recorded ||= recorded;
  }
}
