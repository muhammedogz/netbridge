/** What a row of the list says of an entry, as plain text: its name, its status, and what else is worth a tag. */
import { cacheText, codePlace, startedAt, statusName, statusOf, tokenTiming } from '../../src/protocol';
import type { CodeLine, InboundKind } from '../../src/protocol';
import { fullStatus, isGrpcCall, mockText, pathOf, placeParts, queryOf } from './lib';
import { callName, counted } from './names';
import type { CapturedRequest } from './types';

/**
 * What tells a call apart, then where it went, like the DevTools Network tab:
 * a narrow column cuts the host, not the name.
 */
export function nameParts({ url, gql, inbound }: { url: string; gql?: string[]; inbound?: boolean }): [name: string, host: string] {
  try {
    const u = new URL(url);
    // The app's own routes: the whole path tells them apart, and `/` is one too.
    if (inbound) return [pathOf(url), u.host];
    const name = callName({ url, gql });
    if (gql?.length) return [name || gql[0], u.host + u.pathname];
    const path = u.pathname.replace(/\/$/, '');
    // The rest of the path, without what the name has of it.
    return [name, path ? u.host + path.slice(0, -1 - (name.length - queryOf(u).length)) : ''];
  } catch {
    return [url, ''];
  }
}

/** The name of a row. A server action has the function it ran, not the page it was called from. */
export function rowName(r: CapturedRequest): [name: string, host: string] {
  const { serverAction: action } = r;
  if (action) return [action.name ?? `${action.id.slice(0, 10)}…`, pathOf(r.url)];
  const [name, host] = nameParts({ url: r.url, gql: r.gql, inbound: r.source === 'inbound' });
  return [name, r.source === 'inbound' ? '' : host];
}

/** The request a call was made for, as its column has it. */
export function madeFor(r: CapturedRequest, parent: CapturedRequest | undefined): { text: string; title: string } {
  if (parent) {
    const path = pathOf(parent.url);
    return { text: parent.method === 'GET' ? path : `${parent.method} ${path}`, title: `made for ${parent.method} ${parent.url}` };
  }
  if (r.source === 'replay') return { text: 'netbridge', title: 'sent again by netbridge, not by your app' };
  if (r.parentId) return { text: 'no longer listed', title: 'the request it was made for left the list to make room' };
  return { text: 'background', title: 'made outside any request: at startup, on a timer, or in a job' };
}

/** A line of code whole, in a part that a narrow column cuts and one that it keeps. */
export function codeParts(line: CodeLine): { before: string; name: string; after: string } {
  const place = codePlace(line);
  const [name, rest] = placeParts(line);
  // For the code of a package the name comes first.
  return place.endsWith(name) ? { before: place.slice(0, -name.length), name, after: '' } : { before: '', name, after: rest };
}

export type Tone = '' | 'warn' | 'err' | 'wait';

export interface StatusText {
  /** Five characters at most, which is what the column has room for. */
  text: string;
  tone: Tone;
  title?: string;
  /** What doesn't fit there, next to the name. */
  note?: string;
}

/** Only what failed has a colour. */
export function statusText(r: CapturedRequest): StatusText {
  const code = statusOf(r);
  const tone: Tone = r.state === 'error' || (code ?? 0) >= 500 ? 'err' : (code ?? 0) >= 400 ? 'warn' : '';
  if (r.grpc) {
    const name = statusName(r);
    const title = fullStatus(r);
    if (r.cancelled) return { text: 'cut', tone, title: `${title}: the app stopped reading before the end` };
    // `NOT_FOUND`, `UNAUTHENTICATED`: longer than any status of HTTP.
    return tone ? { text: 'ERR', tone, title, note: name } : { text: name, tone, title };
  }
  if (r.state === 'error') return { text: 'ERR', tone, title: `${code == null ? '' : `${code}, then: `}${r.error || 'no answer'}` };
  if (r.state === 'pending')
    return code == null
      ? { text: '…', tone: 'wait', title: 'no answer yet' }
      : { text: `${code}…`, tone: tone || 'wait', title: 'headers received, body still arriving' };
  if (code == null) return { text: '?', tone };
  if (r.cancelled) return { text: String(code), tone, title: fullStatus(r), note: 'cut' };
  return { text: String(code), tone, title: fullStatus(r) };
}

export const KIND_TITLE: Record<InboundKind, string> = {
  page: 'a full page load',
  navigation: 'a client-side navigation: the RSC payload of the next page',
  prefetch: 'a prefetch of a page the user may open next',
  action: 'a server action call',
  api: 'an API route',
};

export interface Tag {
  text: string;
  title: string;
  /** Its colour, see `.tag` in styles.css. */
  look?: 'mock' | 'err';
  /** Repeats what the status says, so a narrow list leaves it out. */
  said?: true;
}

const KIND_TAG: Partial<Record<InboundKind, string>> = { navigation: 'nav', prefetch: 'prefetch', action: 'action' };

/** What was wrong with a request's tokens when the call went out, or null. */
export function staleToken(r: CapturedRequest): string | null {
  const at = startedAt(r);
  for (const { claims } of r.reqTokens ?? []) {
    const bad = tokenTiming(claims, at)?.bad;
    if (bad) return bad;
  }
  return null;
}

/** What the columns don't say. `stale` is what was wrong with its token, if anything. */
export function tagsOf(r: CapturedRequest, stale: string | null): Tag[] {
  const tags: Tag[] = [];
  const kind = r.kind && KIND_TAG[r.kind];
  if (r.kind && kind) tags.push({ text: kind, title: KIND_TITLE[r.kind] });
  if (r.mocked) {
    const text = r.mockAction === 'delay' ? 'delayed' : r.mockAction === 'fail' ? 'mock fail' : 'mocked';
    tags.push({ text, title: mockText(r), look: 'mock' });
  }
  if (r.cache) tags.push({ text: r.cache === 'hit' ? 'cached' : 'shared', title: cacheText(r) });
  if (r.source === 'replay') tags.push({ text: 'replay', title: 'sent again by netbridge' });
  if (isGrpcCall(r)) tags.push({ text: 'gRPC', title: 'a gRPC call' });
  const op = r.gql?.[0].split(' ')[0];
  if (op && op !== 'query') tags.push({ text: op, title: `GraphQL ${r.gql?.join(', ')}` });
  if (r.hops) tags.push({ text: 'redirected', title: r.hops.map((h) => `${h.status ?? '…'} ${h.method} ${h.url}`).join('\n') });
  if (r.gqlErrors?.length)
    tags.push({ text: counted(r.gqlErrors.length, 'error'), title: r.gqlErrors.join('\n'), look: 'err' });
  // Only where it was refused; the pane has it for every other call.
  if (stale && [401, 403].includes(statusOf(r) ?? 0)) tags.push({ text: stale, title: 'a JWT in the request headers', look: 'err', said: true });
  // What failed comes first: a narrow list has room for one.
  return [...tags.filter((t) => t.look === 'err'), ...tags.filter((t) => t.look !== 'err')];
}

/** The tooltip of a name: the whole url, and what has no column of its own. */
export function nameTitle(r: CapturedRequest, repeats = 0, context = false): string {
  return [
    r.url,
    r.serverAction && `server action ${r.serverAction.name ?? r.serverAction.id}${r.serverAction.file ? ` in ${r.serverAction.file}` : ''}`,
    r.kind && KIND_TITLE[r.kind],
    r.gql && `GraphQL ${r.gql.join(', ')}`,
    repeats > 1 && `the same call ran ${repeats} times for this request`,
    context && 'not a match itself: here for its calls that are',
  ]
    .filter(Boolean)
    .join('\n');
}
