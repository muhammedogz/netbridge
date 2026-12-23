/** Limits that the app processes and the collector share. The sizes are from the environment. */
import { setting } from './settings';

const MB = 1024 * 1024;
const UNITS: Record<string, number> = { k: 1024, m: MB, g: 1024 * MB };

/** A size in bytes, plain or with a unit (`512KB`, `2MB`); undefined for anything else. */
export function parseBytes(value: string | undefined): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:([kmg])i?b?|b)?\s*$/i.exec(value ?? '');
  return m ? Math.floor(Number(m[1]) * (UNITS[m[2]?.toLowerCase()] ?? 1)) : undefined;
}

/** Body bytes kept per request and per response. */
export const BODY_LIMIT = Math.min(parseBytes(setting('NETBRIDGE_BODY_LIMIT')) ?? 256 * 1024, 32 * MB);

/**
 * Longest event on its way to the collector, in bytes. Follows the body
 * limit: one event can carry two bodies, and JSON or base64 makes each longer.
 */
export const MAX_EVENT_BYTES = Math.max(16 * MB, 8 * BODY_LIMIT);

/**
 * Work that follows the response (Next's after(), a log flush) still belongs
 * to the request. A call made this long after the response and the request's
 * previous call does not: it comes from a timer the request merely happened
 * to schedule, such as an OpenTelemetry batch export, which would otherwise
 * be pinned to whichever request first started it.
 */
export const AFTER_RESPONSE_GRACE_MS = 2000;
