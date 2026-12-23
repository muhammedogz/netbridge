/**
 * A server that does to fetch what Next.js does, down to what netbridge goes
 * by. It is put into node_modules/next/dist, and does it like the version next
 * to it: 13.4.0, 13 for 13.4.19 to 14.1, 14 for 14.2, and 15 and later. A path
 * is a function of the app's in app.cjs: `/dev/page` with the notes that a dev
 * server takes, `/start/page` without. `/start/page?draft` is one in draft mode,
 * and `/start/page?route` a route handler.
 */
const { AsyncLocalStorage } = require('async_hooks');
const http = require('http');
const { version } = require('../package.json');
const major = parseInt(version, 10);
const app = require('../../../app.cjs');

/** What there is for one request. */
const works = new AsyncLocalStorage();
const cache = new Map();
const locks = new Map();

/** Next.js says where a response is from, since version 15 the way that fetch does unless it is from the cache. */
function from(url, response, likeFetch = false) {
  if (version === '13.4.0') return response;
  return Object.defineProperty(response, 'url', { value: url, configurable: likeFetch, enumerable: likeFetch });
}

/** Two responses out of one. */
function split({ body, status, statusText, headers, url }) {
  return body.tee().map((half) => from(url, new Response(half, { status, statusText, headers }), major >= 15));
}

/** Equal calls of one render get the same response, or error, unless they come with a signal. */
function sharing(below, twice) {
  const renders = new WeakMap();
  return (input, init) => {
    const render = works.getStore()?.incrementalCache;
    const { method, url, headers } = input instanceof Request ? input : new Request(input, init);
    if (!render || method !== 'GET' || init?.signal) return below(input, init);
    if (!renders.has(render)) renders.set(render, new Map());
    const answers = renders.get(render);
    const key = JSON.stringify([url, ...headers]);
    const both = (answers.get(key) ?? below(input, init)).then(twice);
    const rest = both.then(([, second]) => second);
    rest.catch(() => {});
    answers.set(key, rest);
    return both.then(([first]) => first);
  };
}

/** Calls whose answer is to be kept wait for an equal one that is under way. What comes back lets the next ones go on. */
async function lock(key) {
  await locks.get(key);
  let unlock;
  locks.set(key, new Promise((resolve) => (unlock = resolve)));
  return unlock;
}

/** Put the body of a response into the cache, unless it is too large. */
async function keep(key, response) {
  const text = await response.text();
  if (text.length < 2 * 1024 * 1024) cache.set(key, text);
  return text;
}

const caching = (below) => async (input, init) => {
  const url = input instanceof Request ? input.url : new URL(input).href;
  const start = major < 15 ? Date.now() : performance.timeOrigin + performance.now();
  const { fetchMetrics, isDraftMode, fetchCache } = works.getStore();
  if (isDraftMode) return below(input, init);
  const { cache: option, next } = init ?? {};
  let revalidate = next?.revalidate ?? (option === 'force-cache' || fetchCache === 'auto' ? false : 0);
  if (option === 'no-store' || fetchCache === 'force-no-store') revalidate = 0;
  const note = (cacheStatus) => {
    // Up to 14 only the first call to a url is noted.
    if (!fetchMetrics || (major < 15 && fetchMetrics.some((n) => n.url === url))) return;
    const isAuto = fetchCache === 'auto' && !option && !next;
    fetchMetrics.push({ url, start, cacheStatus, cacheReason: isAuto ? 'auto cache' : `revalidate: ${revalidate}` });
  };
  const key = url + (init?.body ?? '');
  const send = async (unlock) => {
    let isKept;
    try {
      const res = await below(input, init);
      if (unlock) note(revalidate === 0 ? 'skip' : 'miss');
      if (revalidate === 0) return res;
      const [kept, given] = major >= 15 ? split(res) : [res];
      isKept = keep(key, kept);
      return given ?? from(url, new Response(await isKept, { headers: res.headers, status: res.status }));
    } finally {
      void Promise.resolve(isKept).then(unlock, unlock);
    }
  };
  const answer = async () => {
    if (revalidate === 0) return send(() => {});
    const unlock = await lock(key);
    if (!cache.has(key) && !url.startsWith('filled:')) return send(unlock);
    unlock();
    // A stale answer is given all the same, while it is asked for again.
    if (url.includes('stale')) void send();
    note('hit');
    const headers = { 'content-type': 'application/json' };
    return from(url, new Response(cache.get(key) ?? 'null', { headers, status: 200 }));
  };
  // The lines of the app are gone from the stack once it has looked into the cache.
  return new Promise((resolve, reject) => setImmediate(() => answer().then(resolve, reject)));
};

/** Up to version 14 this runs in a copy of what there is for the request. */
const unstable_cache = (work) => () =>
  major >= 15 ? work() : works.run({ ...works.getStore(), fetchCache: 'force-no-store' }, work);

const mark = Symbol.for('next-patch');

function patchFetch() {
  const marks = { __nextPatched: true, __nextGetStaticStore: () => works };
  if (major >= 15) {
    if (globalThis[mark] === true) return;
    const next = Object.assign(caching(sharing(globalThis.fetch, split)), marks);
    globalThis[mark] = true;
    globalThis.fetch = next;
  } else if (major === 14) {
    if ('__nextPatched' in globalThis.fetch && globalThis.fetch.__nextPatched === true) return;
    const original = globalThis.fetch;
    // The signal is for the fetch of React, which then leaves it to this one.
    const alone = (input, init) => original(input, { ...init, signal: new AbortController().signal });
    globalThis.fetch = Object.assign(caching(sharing(alone, split)), marks);
  } else {
    let original = globalThis.fetch;
    if (version !== '13.4.0') {
      if (!globalThis._nextOriginalFetch) globalThis._nextOriginalFetch = globalThis.fetch;
      original = globalThis._nextOriginalFetch;
    }
    if (globalThis.fetch.__nextPatched) return;
    globalThis.fetch = caching(original);
    globalThis.fetch.__nextGetStaticStore = marks.__nextGetStaticStore;
    globalThis.fetch.__nextPatched = true;
  }
}

/** The React that comes with 13 and 14 has a fetch of its own for that. It wraps the one it finds, and copies what is on it. */
let loaded = major >= 15;
async function loadReact() {
  if (loaded) return;
  loaded = true;
  const original = fetch;
  const cachedFetch = sharing(original, (res) => [res.clone(), res]);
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
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const [, mode, name] = pathname.split('/');
    const isRoute = searchParams.has('route');
    const work = {
      incrementalCache: {},
      isDraftMode: searchParams.has('draft'),
      // Up to version 14 a route handler keeps what doesn't say otherwise.
      fetchCache: isRoute && major < 15 ? 'auto' : undefined,
      fetchMetrics: mode === 'dev' ? [] : undefined,
    };
    works.run(work, async () => {
      try {
        if (mode === 'reload') return void res.end(resetFetch());
        // A page comes with React, and a route handler without. So either can be the first to wrap fetch.
        if (!isRoute) await loadReact();
        patchFetch();
        res.end(JSON.stringify((await app[name]({ unstable_cache })) ?? null));
      } catch (err) {
        res.writeHead(500).end(String(err.stack));
      }
    });
  })
  .listen(0, '127.0.0.1');
