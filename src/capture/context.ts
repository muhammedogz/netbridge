/**
 * Request correlation. AsyncLocalStorage follows an inbound request's handler
 * through awaits, timers and promise chains, so an outbound call made while
 * handling it can name it as its parent, with no help from the app.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { Hop } from '../protocol';
import { now } from './clock';

export interface InboundContext {
  id: string;
  /** Records the inbound entry; called on its first outbound call. */
  open(): void;
  /** When the response closed, then pushed forward by each call made after it. */
  idleSince?: number;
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

/** Id of the inbound request being handled here, if any. */
export function currentParent(): string | undefined {
  const ctx = inbound.getStore();
  if (!ctx) return undefined;
  if (ctx.idleSince !== undefined) {
    const at = now();
    if (at - ctx.idleSince > AFTER_RESPONSE_GRACE_MS) return undefined;
    ctx.idleSince = at;
  }
  ctx.open();
  return ctx.id;
}

/**
 * One call of the fetch wrapper. Node's fetch is built on undici, so its
 * requests also show up on undici's diagnostics channels: the listener there
 * notes them here, one per redirect, instead of recording them twice.
 */
export interface FetchCall {
  hops: Hop[];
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
