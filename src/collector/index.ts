/**
 * netbridge collector: runs inside the CLI process.
 *
 * Endpoints:
 *   GET  /              the web UI
 *   GET  /events        SSE stream of capture events (backlog + live)
 *   POST /ingest        NDJSON capture events from preloaded app processes
 *   GET  /api/health    discovery: { app: "netbridge", version, requests, now,
 *                       ports, unseen, cwd, command }
 *   GET  /api/requests  JSON dump of the merged request table; optional query:
 *                       parent=<id> source=<s> since=<ms> q=<text> limit=<n>
 *                       summary=1
 *   GET  /api/requests/<id>  one entry
 *   GET  /api/config    view settings for the UI (--hide patterns)
 *   POST /api/clear     reset the buffer
 *   POST /api/resend    re-issue a captured (optionally edited) request
 *   GET/PUT/POST /api/mocks, DELETE /api/mocks/<id>   mock rules
 *   GET  /api/mocks/stream   rules feed for the app processes (token)
 *   *    /__mock/<id>   answers an http-module call a rule mocks (token)
 *
 * With a password (--shared) all but the app's own processes need it, every
 * request but a GET is refused, and secrets are hidden before they are stored.
 */
import * as http from 'http';
import { PASSWORD_WANTED, PORT_RANGE, mergeEvent, overSocket, readableBody, sideOf, statusName, statusReason, summarize } from '../protocol';
import type { Entry, EntrySummary, Health, NetbridgeEvent } from '../protocol';
import { hasPassword, isData, mockAskedFor, refusal, tokenMatches } from './guard';
import { jsonError, readJson, sendJson, streamJsonArray } from './http-util';
import { BODY_LIMIT } from '../limits';
import { packageVersion } from '../version';
import { Ingest } from './ingest';
import { maskEvent, maskText } from './mask';
import { MockStore } from './mocks';
import { executeResend, parseResend } from './resend';
import { SseHub } from './sse';
import { serveStatic } from './static';
import { RequestStore } from './store';

// Cap on a /api/resend payload or a mock rule: an edited body plus headers.
const MAX_JSON_BYTES = Math.max(4 * 1024 * 1024, 8 * BODY_LIMIT);
/** How long close() waits for the last events, coming in and going out. */
const CLOSE_MS = 500;

/** Names of clients to keep, more than any app has. */
const MAX_UNSEEN = 20;

export interface CollectorHandle {
  port: number;
  /** Requests in the buffer. */
  size(): number;
  /** Clients that the app has made calls with, but whose calls can't be seen. */
  unseen(): string[];
  /** Whether a process of the app has listened for requests. */
  hasServer(): boolean;
  /** Take in what the app's processes still have to say, pass it on, and stop. */
  close(): Promise<void>;
}

export interface CollectorOptions {
  /** Told once, of the first call that the app makes: its method, and its url without the query. */
  onFirstCall?: (call: string) => void;
  /** Told once of each client that the app makes calls with, but whose calls can't be seen. */
  onUnseen?: (client: string) => void;
  /** `--hide` patterns the UI seeds its filter box with (view only). */
  exclude?: string[];
  /** Secret the preloaded processes send with /ingest (x-netbridge-token). */
  token: string;
  /** Budget for retained bodies and headers, see DEFAULT_BUFFER_LIMIT. */
  bufferLimit?: number;
  /** Extra host names served besides loopback (NETBRIDGE_ALLOWED_HOSTS). */
  allowedHosts?: ReadonlySet<string>;
  /** Mock rules (and the --mocks file they are saved to). */
  mocks?: MockStore;
  /** Shared with others: they need this password, can only read, and see no secrets (--shared). */
  password?: string;
  /** The address to listen on, 127.0.0.1 unless given. */
  host?: string;
  /** What is being run, and where; lets a client tell collectors apart. */
  command?: string;
  cwd?: string;
}

/** Whether a process is still running (a port it reported may be stale). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether `text` is in an entry: url, headers, bodies or error, in any case. */
function textMatcher(text: string): (e: Entry) => boolean {
  const re = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const inHeaders = (h?: Record<string, string>) => Object.entries(h ?? {}).some(([k, v]) => re.test(`${k}: ${v}`));
  const inBody = (e: Entry, side: 'request' | 'response') => re.test(readableBody(sideOf(e, side)) ?? '');
  return (e) =>
    re.test(e.url) ||
    re.test(e.error ?? '') ||
    (e.grpc !== undefined && re.test(`${statusName(e)} ${statusReason(e)}`)) ||
    inBody(e, 'request') ||
    inBody(e, 'response') ||
    inHeaders(e.reqHeaders) ||
    inHeaders(e.resHeaders) ||
    inHeaders(e.resTrailers);
}

/** The id a path ends with, decoded. */
function idAfter(prefix: string, pathname: string): string {
  const id = pathname.slice(prefix.length);
  try {
    return decodeURIComponent(id);
  } catch {
    return id; // no escape after all, such as `%`
  }
}

/** The /api/requests query: which entries, and whether to drop bodies. */
function selectEntries(all: Entry[], query: URLSearchParams): Entry[] {
  let list = all;
  const parent = query.get('parent');
  const source = query.get('source');
  const since = Number(query.get('since'));
  if (parent) list = list.filter((e) => e.parentId === parent);
  if (source) list = list.filter((e) => e.source === source);
  // A call still running is of interest however long ago it began.
  if (since > 0) list = list.filter((e) => e.ts >= since || e.state === 'pending');
  const text = query.get('q');
  if (text) list = list.filter(textMatcher(text));
  const limit = Number(query.get('limit'));
  if (limit > 0 && list.length > limit) list = list.slice(-limit);
  return list;
}

export function startCollector(preferredPort: number, options: CollectorOptions): Promise<CollectorHandle> {
  const store = new RequestStore(options.bufferLimit);
  const hub = new SseHub();
  const mocks = options.mocks ?? new MockStore();
  const { password, cwd } = options;
  const shared = password !== undefined;
  // Its arguments may have a secret, too.
  const command = shared && options.command ? maskText(options.command) : options.command;
  mocks.onChange((rules) => hub.named('mocks', rules));
  // Ports the app processes listen on, by port: the pid that reported it.
  const ports = new Map<number, number>();
  const version = packageVersion();
  // startedAt tells runs apart: the UI merges the exclusions into its saved
  // filter once per run, so a reload doesn't undo the user's edits.
  const viewConfig = JSON.stringify({
    exclude: options.exclude ?? [],
    startedAt: Date.now(),
    bufferLimit: store.maxBytes,
    version,
    cwd,
    shared,
  });
  // The bound port, for the Origin check; set once listening.
  let listeningPort = 0;

  // A summary reads the bodies (GraphQL, sizes, repeats), and the overlay
  // asks for the same ones every second or so. Kept once a call is over.
  const summaries = new WeakMap<Entry, EntrySummary>();
  function summaryOf(entry: Entry): EntrySummary {
    const known = summaries.get(entry);
    if (known) return known;
    const summary = summarize(entry);
    if (entry.state !== 'pending') summaries.set(entry, summary);
    return summary;
  }

  let hasCall = false;
  function record(given: NetbridgeEvent): void {
    const event = shared ? maskEvent(given) : given;
    const before = store.get(event.id);
    if (before) summaries.delete(before);
    if (store.record(event)) hub.event(event);
    if (!hasCall && event.phase === 'start' && event.source !== 'inbound') {
      hasCall = true;
      options.onFirstCall?.(`${event.method} ${event.url?.split('?')[0]}`);
    }
  }

  // They stay when the list is cleared, as they are about the app and not about a call.
  const unseen = new Set<string>();
  function onUnseen(client: string): void {
    if (unseen.has(client) || unseen.size >= MAX_UNSEEN) return;
    unseen.add(client);
    hub.named('unseen', [...unseen]);
    options.onUnseen?.(client);
  }

  const ingest = new Ingest({
    store,
    mocks,
    cwd: options.cwd ?? process.cwd(),
    record,
    onListen: (port, pid) => ports.set(port, pid),
    onUnseen,
  });

  async function resend(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // This endpoint makes the collector issue outbound requests. On top of the
    // Origin guard every POST passes, require application/json: cross-origin
    // that makes a preflighted request, and the preflight fails since we send
    // no CORS headers. curl/scripts without an Origin just set the header.
    const ctype = String(req.headers['content-type'] || '');
    if (!/^application\/json\b/i.test(ctype.trim())) {
      return jsonError(res, 415, 'content-type must be application/json');
    }
    const payload = await readJson(req, res, MAX_JSON_BYTES);
    if (payload === undefined) return;
    const isCalled = (socket: string) => store.values().some((e) => overSocket(e.url)?.socket === socket);
    const parsed = parseResend(payload, (id) => store.get(id), isCalled);
    if ('error' in parsed) return jsonError(res, parsed.status, parsed.error);
    // Both success and network failure are recorded entries: reply 200 with
    // the settled entry either way so callers get the result inline. Put
    // together here, since the table may be cleared meanwhile.
    let entry: Entry | undefined;
    await executeResend(parsed.spec, (event) => {
      entry = mergeEvent(entry, event);
      record(event);
    });
    sendJson(res, 200, entry);
  }

  async function editMocks(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Same reasoning as /api/resend: JSON only, so a cross-origin page can't
    // send it without a preflight that fails.
    const ctype = String(req.headers['content-type'] || '');
    if (!/^application\/json\b/i.test(ctype.trim())) {
      return jsonError(res, 415, 'content-type must be application/json');
    }
    const payload = await readJson(req, res, MAX_JSON_BYTES);
    if (payload === undefined) return;
    const result = req.method === 'PUT' ? mocks.replace(payload) : mocks.upsert(payload);
    if (typeof result === 'string') return jsonError(res, 400, result);
    sendJson(res, 200, result);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url || '/';
    const method = req.method;
    let parsed: URL;
    try {
      parsed = new URL(url, 'http://collector');
    } catch {
      return jsonError(res, 400, 'invalid url');
    }
    const { pathname, searchParams } = parsed;
    const mock = mockAskedFor(parsed, req.headers['x-netbridge-mock'], options.token);
    if (mock !== undefined) return mocks.serve(mock, req, res);
    const refused = refusal(req, pathname, listeningPort, options.token, shared ? 'any' : options.allowedHosts);
    if (refused) return jsonError(res, refused.status, refused.error);

    // Only the app processes netbridge launched hold the token.
    if (pathname === '/api/mocks/stream' || pathname.startsWith('/__mock/')) {
      if (!tokenMatches(req.headers['x-netbridge-token'], options.token)) {
        return jsonError(res, 401, 'missing or invalid token');
      }
      if (pathname === '/api/mocks/stream') return mocks.subscribe(req, res);
      return mocks.serve(idAfter('/__mock/', pathname), req, res);
    }

    res.setHeader('x-content-type-options', 'nosniff');
    if (isData(pathname)) {
      // For browsers that don't say who asks. Another page can't load it as a script or an image then.
      res.setHeader('cross-origin-resource-policy', 'same-origin');
      // A browser would keep it on the disk, for longer than netbridge runs.
      res.setHeader('cache-control', 'no-store');
    }

    if (method === 'POST' && url === '/ingest') return ingest.handle(req, res);
    if (password !== undefined) {
      if (!hasPassword(req.headers.authorization, password)) {
        res.setHeader('www-authenticate', PASSWORD_WANTED);
        return jsonError(res, 401, 'this netbridge is shared and needs its password: HTTP Basic, with any user name');
      }
      if (method !== 'GET') return jsonError(res, 403, 'this netbridge is shared, so it can only be read');
      // nginx would hold back the events otherwise.
      res.setHeader('x-accel-buffering', 'no');
    }
    if (method === 'POST' && url === '/api/resend') return resend(req, res);
    if (method === 'POST' && url === '/api/clear') {
      store.clear();
      hub.named('clear', {});
      res.writeHead(204).end();
      return;
    }
    if (method === 'GET' && pathname === '/events') return hub.subscribe(req, res, store.values(), mocks.list(), [...unseen]);
    if (method === 'GET' && pathname === '/api/health') {
      const live = [...ports].filter(([, pid]) => alive(pid)).map(([port]) => port);
      const health: Health = { app: 'netbridge', version, requests: store.size, now: Date.now(), ports: live, unseen: [...unseen], cwd, command };
      return sendJson(res, 200, health);
    }
    if (method === 'GET' && pathname === '/api/requests') {
      const list = selectEntries(store.values(), searchParams);
      return searchParams.get('summary') === '1' ? streamJsonArray(res, list, summaryOf) : streamJsonArray(res, list);
    }
    if (method === 'GET' && pathname.startsWith('/api/requests/')) {
      const entry = store.get(idAfter('/api/requests/', pathname));
      return entry ? sendJson(res, 200, entry) : jsonError(res, 404, 'unknown request id');
    }
    if (pathname === '/api/mocks') {
      if (method === 'GET') return sendJson(res, 200, mocks.list());
      if (method === 'PUT' || method === 'POST') return editMocks(req, res);
    }
    if (method === 'DELETE' && pathname.startsWith('/api/mocks/')) {
      const removed = mocks.remove(idAfter('/api/mocks/', pathname));
      if (typeof removed === 'string') return jsonError(res, 400, removed);
      return removed ? void res.writeHead(204).end() : jsonError(res, 404, 'unknown mock rule');
    }
    if (method === 'GET' && pathname === '/api/config') return sendJson(res, 200, viewConfig);
    if (method === 'GET') {
      if (serveStatic(url, res)) return;
      if (url === '/' || url.startsWith('/?')) {
        res.writeHead(500).end('netbridge UI not found. Was the package built? (pnpm build)');
        return;
      }
    }
    res.writeHead(404).end('not found');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) jsonError(res, 500, 'internal error');
      else res.destroy();
    });
  });
  // An app's process keeps one request open for as long as it runs; Node
  // would cut it after five minutes.
  server.requestTimeout = 0;

  async function close(): Promise<void> {
    const patience = new Promise<void>((resolve) => setTimeout(resolve, CLOSE_MS));
    await Promise.race([ingest.idle(), patience]);
    await Promise.race([hub.close(), patience]);
    server.close();
  }

  return new Promise((resolve, reject) => {
    let attempts = 0;
    const tryListen = (port: number) => {
      attempts += 1;
      // Pair the handlers and detach the loser: a stale 'listening' callback
      // from a failed attempt must never resolve with the busy port number.
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        // Stop before 65536: server.listen() throws a synchronous RangeError on
        // an out-of-range port, which would escape this handler uncaught.
        // Windows keeps ranges of ports for itself, and has EACCES for those. For
        // the ports below 1024 that means what it says.
        const isTaken = err.code === 'EADDRINUSE' || (err.code === 'EACCES' && port >= 1024);
        if (isTaken && attempts < PORT_RANGE && port < 65535) {
          tryListen(port + 1);
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const address = server.address();
        listeningPort = address && typeof address === 'object' ? address.port : port;
        resolve({ port: listeningPort, size: () => store.size, unseen: () => [...unseen], hasServer: () => ports.size > 0, close });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, options.host ?? '127.0.0.1');
    };
    tryListen(preferredPort);
  });
}
