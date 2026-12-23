/**
 * A server that does to fetch what Next.js does, down to what netbridge goes
 * by. It is put into node_modules/next/dist, and does it like the version next
 * to it: 13 for 13.4 to 14.1, 14 for 14.2, and 15 and later. A path is a
 * function of the app's in app.cjs: `/dev/page` with the notes that a dev
 * server takes, `/start/page` without.
 */
const { AsyncLocalStorage } = require('async_hooks');
const http = require('http');
const major = parseInt(require('../package.json').version, 10);
const app = require('../../../app.cjs');

const works = new AsyncLocalStorage();
const cache = new Map();

/** Equal calls of one render get the same response. */
function sharing(below) {
  const renders = new WeakMap();
  return (input, init) => {
    const work = works.getStore();
    const { method, url, headers } = input instanceof Request ? input : new Request(input, init);
    if (!work || method !== 'GET' || init?.signal) return below(input, init);
    if (!renders.has(work)) renders.set(work, new Map());
    const responses = renders.get(work);
    const key = JSON.stringify([url, ...headers]);
    if (!responses.has(key)) responses.set(key, below(input, init));
    return responses.get(key).then((res) => res.clone());
  };
}

const caching = (below) => async (input, init) => {
  const url = input instanceof Request ? input.url : new URL(input).href;
  const start = major < 15 ? Date.now() : performance.timeOrigin + performance.now();
  const { fetchMetrics } = works.getStore();
  const { revalidate = init?.cache === 'force-cache' ? false : 0 } = init?.next ?? {};
  const note = (cacheStatus) => {
    // Up to 14 only the first call to a url is noted.
    if (!fetchMetrics || (major < 15 && fetchMetrics.some((n) => n.url === url))) return;
    fetchMetrics.push({ url, start, cacheStatus, cacheReason: `revalidate: ${revalidate}` });
  };
  const key = url + (init?.body ?? '');
  const send = async (isStale) => {
    const res = await below(input, init);
    if (!isStale) note(revalidate === 0 ? 'skip' : 'miss');
    if (revalidate === 0) return res;
    cache.set(key, await res.text());
    return new Response(cache.get(key), res);
  };
  const answer = async () => {
    if (revalidate === 0 || !cache.has(key)) return send(false);
    // A stale answer is given all the same, while it is asked for again.
    if (url.includes('stale')) void send(true);
    note('hit');
    return new Response(cache.get(key), { headers: { 'content-type': 'application/json' } });
  };
  // The lines of the app are gone from the stack once it has looked into the cache.
  return new Promise((resolve, reject) => setImmediate(() => answer().then(resolve, reject)));
};

const mark = Symbol.for('next-patch');

function patchFetch() {
  const marks = { __nextPatched: true, __nextGetStaticStore: () => works };
  if (major >= 15) {
    if (globalThis[mark] === true) return;
    const next = Object.assign(caching(sharing(globalThis.fetch)), marks);
    globalThis[mark] = true;
    globalThis.fetch = next;
  } else if (major === 14) {
    if ('__nextPatched' in globalThis.fetch && globalThis.fetch.__nextPatched === true) return;
    globalThis.fetch = Object.assign(caching(sharing(globalThis.fetch)), marks);
  } else {
    if (!globalThis._nextOriginalFetch) globalThis._nextOriginalFetch = globalThis.fetch;
    if (globalThis.fetch.__nextPatched) return;
    globalThis.fetch = caching(globalThis._nextOriginalFetch);
    globalThis.fetch.__nextGetStaticStore = marks.__nextGetStaticStore;
    globalThis.fetch.__nextPatched = true;
  }
}

/** The React that comes with 13 and 14 has a fetch of its own for that. It wraps the one it finds, and copies what is on it. */
let loaded = major >= 15;
function loadReact() {
  if (loaded) return;
  loaded = true;
  const original = fetch;
  const cachedFetch = sharing(original);
  Object.assign(cachedFetch, original);
  // biome-ignore lint/suspicious/noGlobalAssign: as React does it
  fetch = cachedFetch;
}

/** For a hot reload the dev server puts the fetch back that it started with. */
let first;
function resetFetch() {
  globalThis.fetch = first;
  globalThis[mark] = false;
}

app.register?.();
first = globalThis.fetch;
http
  .createServer((req, res) => {
    const [, mode, name] = new URL(req.url, 'http://x').pathname.split('/');
    works.run({ fetchMetrics: mode === 'dev' ? [] : undefined }, async () => {
      try {
        if (mode === 'reload') return void res.end(resetFetch());
        // Either can be first: it takes React for a page, and none for a route handler.
        if (major === 14) loadReact();
        patchFetch();
        loadReact();
        res.end(JSON.stringify((await app[name]()) ?? null));
      } catch (err) {
        res.writeHead(500).end(String(err.stack));
      }
    });
  })
  .listen(0, '127.0.0.1');
