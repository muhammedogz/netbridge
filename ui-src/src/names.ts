import { hostOf, overSocket } from '../../src/protocol';
import { pathOf, queryOf } from './lib';
import type { CapturedRequest } from './types';

type Named = Pick<CapturedRequest, 'url' | 'gql'>;

// An id segment (`/users/42`, `/orders/<uuid>`) says little on its own.
const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24,})$/i;

/**
 * What tells a call apart, short: the last part of its path with the query
 * (`products/42`, `prices?sku=42`), or the name of a GraphQL operation.
 */
export function callName({ url, gql }: Named): string {
  if (gql?.length) return gql[0].split(' ').slice(1).join(' ') + (gql.length > 1 ? ` +${gql.length - 1}` : '');
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts.slice(ID_SEGMENT.test(parts.at(-1) ?? '') ? -2 : -1).join('/');
    return (last || u.host) + queryOf(u);
  } catch {
    return url;
  }
}

/** The path and the host of a call; the socket for one that went over a Unix socket. */
export function pathAndHost(url: string): { path: string; host: string } {
  const unix = overSocket(url);
  if (unix) return { path: unix.path, host: `unix:${unix.socket}` };
  const host = hostOf(url);
  return host === url ? { path: url, host: '' } : { path: pathOf(url), host };
}

/** Why what netbridge itself would do is not on offer. */
export const STOPPED = "netbridge isn't running any more";

/** `1 call`, `6 calls`. */
export const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** `twice`, `3 times`. */
export const times = (n: number) => (n === 2 ? 'twice' : `${n} times`);
