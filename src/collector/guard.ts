/**
 * Request guards. Binding to 127.0.0.1 keeps other machines out, but not web
 * pages the developer has open, which can reach the collector through the
 * browser:
 *
 * - DNS rebinding: a page whose hostname re-resolves to 127.0.0.1 is
 *   same-origin with the collector and could read every captured body. The
 *   browser still sends the page's hostname in Host, so only loopback Host
 *   names are served.
 * - Drive-by POSTs: a `text/plain` POST is a CORS "simple request", sent
 *   without a preflight. Browsers attach Origin to every POST, so a present
 *   Origin must be the collector's own. Scripts and curl send none.
 * - Searches by the clock: a page can send a GET as well. It can't read the
 *   answer, but it can time it, and `/api/requests?q=` takes longer when it finds
 *   something. That is enough to guess a secret one letter at a time. So a page of
 *   another origin gets nothing of the captures, not even an answer that depends
 *   on them. Browsers say in Sec-Fetch-Site who asks. Scripts and curl don't.
 * - /ingest additionally requires the per-run token the CLI hands the
 *   preloaded processes, so nothing else can inject entries.
 *
 * Remote dev setups that proxy the UI under another name (Codespaces,
 * Gitpod) list that name in NETBRIDGE_ALLOWED_HOSTS; it is then accepted as
 * a Host and as an Origin.
 *
 * With --shared the password takes the place of the Host check, since the UI
 * may be opened under any name. A page that rebinds its own name doesn't have
 * it: browsers keep a password for the origin it was typed in for.
 */
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type * as http from 'http';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Host names served besides loopback. */
export type Hosts = ReadonlySet<string> | 'any';

function hostnameOf(value: string): string | null {
  try {
    return new URL(`http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Host header names a loopback address (any port) or an allowed host. */
export function isAllowedHost(host: string | undefined, allowed: Hosts = new Set()): boolean {
  const name = host ? hostnameOf(host) : null;
  return name !== null && (allowed === 'any' || LOOPBACK.has(name) || allowed.has(name));
}

/**
 * Origin is the collector's own (a loopback name on the collector's port),
 * or an allowed host.
 */
export function isOwnOrigin(origin: string, port: number, allowed: Hosts = new Set()): boolean {
  try {
    const u = new URL(origin);
    const name = u.hostname.toLowerCase();
    if (allowed === 'any' || allowed.has(name)) return true;
    return u.protocol === 'http:' && LOOPBACK.has(name) && Number(u.port) === port;
  } catch {
    return false; // a malformed Origin is never ours
  }
}

/** Parse a comma-separated host list (NETBRIDGE_ALLOWED_HOSTS). */
export function parseAllowedHosts(value: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (value ?? '').split(',')) {
    // Copied from the address bar, it comes with a scheme.
    const host = part.trim().replace(/^[a-z]+:\/\//i, '');
    const name = host ? hostnameOf(host) : null;
    if (name) out.add(name);
  }
  return out;
}

/** Constant-time token comparison. */
export function tokenMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether a request has the password, as HTTP Basic has it. Any user name will do. */
export function hasPassword(authorization: string | undefined, password: string): boolean {
  const given = /^basic +([\w+/=-]+) *$/i.exec(authorization ?? '')?.[1];
  if (!given) return false;
  const text = Buffer.from(given, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  // Hashed, so that the time it takes doesn't tell the length.
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return colon >= 0 && timingSafeEqual(digest(text.slice(colon + 1)), digest(password));
}

const MOCKS = '/__mock/';

/** Whether `key` is the one for this rule. It is made from the token, and good for nothing else. */
const isKeyOf = (id: string, key: string | undefined, token: string) => tokenMatches(key, token && createHmac('sha256', token).update(id).digest('hex'));

const decoded = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/**
 * The rule that a call for a mock is about, if that comes with the `host` and
 * `origin` of the real backend. An agent that can't change the headers of a call
 * has the token in its URL. Where the app may get to see that URL, it has a key
 * instead. Or the call has the URL of the backend, with the rule and its key in a
 * header. No web page knows either.
 */
export function mockAskedFor({ pathname, searchParams }: URL, header: string | string[] | undefined, token: string): string | undefined {
  if (typeof header === 'string') {
    const at = header.lastIndexOf('.');
    const id = decoded(header.slice(0, Math.max(at, 0)));
    return id !== undefined && isKeyOf(id, header.slice(at + 1), token) ? id : undefined;
  }
  const id = pathname.startsWith(MOCKS) ? decoded(pathname.slice(MOCKS.length)) : undefined;
  if (id === undefined) return undefined;
  const isKnown = tokenMatches(searchParams.get('token') ?? undefined, token) || isKeyOf(id, searchParams.get('key') ?? undefined, token);
  return isKnown ? id : undefined;
}

/** Whether an answer has something of the captures or the mock rules in it, and not just a file of the UI. */
export const isData = (pathname: string): boolean => pathname === '/events' || pathname.startsWith('/api/');

/**
 * Whether a page of another origin asks, be it for a script, a frame or a new tab.
 * `none` is the address bar, or an extension that was given access.
 */
const isOtherPage = (site: string | string[] | undefined) => site !== undefined && site !== 'same-origin' && site !== 'none';

/**
 * Why a request must be refused, or null when it may proceed. `pathname` is the
 * one that decides on the answer: `//x/api/requests` asks for the captures, too.
 */
export function refusal(
  req: http.IncomingMessage,
  pathname: string,
  port: number,
  token: string,
  allowed: Hosts = new Set()
): { status: number; error: string } | null {
  if (!isAllowedHost(req.headers.host, allowed)) {
    return { status: 403, error: 'host not allowed (see NETBRIDGE_ALLOWED_HOSTS)' };
  }
  if (isData(pathname) && isOtherPage(req.headers['sec-fetch-site'])) {
    return { status: 403, error: 'asked for by a page of another site. If that was a link you clicked, copy the address into the address bar' };
  }
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || req.method === 'PATCH') {
    const origin = req.headers.origin;
    if (origin !== undefined && !isOwnOrigin(origin, port, allowed)) {
      return { status: 403, error: 'cross-origin request rejected' };
    }
    if (req.url === '/ingest' && !tokenMatches(req.headers['x-netbridge-token'], token)) {
      return { status: 401, error: 'missing or invalid ingest token' };
    }
  }
  return null;
}
