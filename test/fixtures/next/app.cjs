/** The app that the server next to this file runs. The name of each call is in its url. */
const { mock } = require('node:test');

const url = (name, route = 'json') => `${process.env.TARGET_ORIGIN}/${route}?call=${name}`;
const json = async (res) => (await res).json();

const menu = () => json(fetch(url('menu'), { next: { revalidate: 60 } })); // menu
const user = () => json(fetch(new Request(url('user'), { cache: 'no-store' }))); // user

exports.page = async function page() {
  const first = await menu(); // once
  const second = await menu(); // again
  return [first, second, ...(await Promise.all([user(), user()]))];
};

/** Without options that would have the answer kept: a tag alone doesn't. */
exports.tags = () => Promise.all([1, 2].map(() => json(fetch(url('tags'), { next: { tags: ['a'] } }))));

/** One answer for all of them, or the cache's from the second one on. */
exports.four = async () => {
  const kept = () => json(fetch(url('four-kept'), { next: { revalidate: 60 } }));
  const sent = () => json(fetch(url('four-sent'), { cache: 'no-store' }));
  for (let i = 0; i < 2; i++) await Promise.all([kept(), kept(), sent(), sent()]);
};

/** Nothing of this is kept, whatever else it says. */
exports.never = async () => {
  for (let i = 0; i < 2; i++) await json(fetch(url('never'), { cache: 'no-store', next: { revalidate: 60 } }));
};

/** Both send the same. The first one's answer is on its way into the cache, which the second one is not to look into. */
exports.mixed = async () => {
  await json(fetch(url('mixed'), { next: { revalidate: 60 } }));
  return json(fetch(url('mixed'), { cache: 'no-store' }));
};

/** A server that sends no status text, as Next.js does for what it has kept. */
exports.terse = () => Promise.all([1, 2].map(() => json(fetch(url('terse', 'terse'), { cache: 'no-store' }))));

/** No option says that it is to be kept. Up to version 14 it is all the same, in a route handler. */
exports.plain = async () => {
  await json(fetch(url('plain')));
  return json(fetch(url('plain')));
};

/** An answer too large to be kept. */
exports.large = async () => {
  for (let i = 0; i < 2; i++) await (await fetch(`${url('large', 'big')}&kb=2100`, { next: { revalidate: 60 } })).text();
};

/** Two functions that ask for the same at the same time. */
exports.functions = ({ unstable_cache }) =>
  Promise.all([1, 2].map(unstable_cache(() => json(fetch(url('functions'), { cache: 'no-store' })))));

/** A connection that is lost. The render doesn't ask again. */
exports.broken = async () => {
  const ask = () => fetch(url('broken', 'boom'), { cache: 'no-store' }).catch((err) => err);
  const errors = await Promise.all([ask(), ask()]);
  errors.push(await ask());
  return errors.map((err) => [err.message, err === errors[0]]);
};

/** More calls than are remembered, and one that is made again in between. */
exports.many = async () => {
  for (let i = 0; i < 1100; i++) {
    if (i % 500 === 0) await user();
    await json(fetch(`filled:${i}`, { cache: 'force-cache' }));
  }
};

/** Different queries, all to one url, and all at the same time. */
exports.graphql = () => {
  const ask = (query, next) => json(fetch(url('graphql', 'echo'), { method: 'POST', body: JSON.stringify({ query }), next }));
  return Promise.all([
    ask('query Me { me }', { revalidate: 0 }),
    ask('query Menu { menu }', { revalidate: 60 }),
    ask('query Shops { shops }', { revalidate: 30 }),
  ]);
};

/** Two that send the same, next to one that is kept. All of them go to one url. */
exports.beside = () => {
  const ask = (lang, init) => json(fetch(url('beside'), { ...init, headers: { 'accept-language': lang } }));
  return Promise.all([ask('en', { next: { revalidate: 60 } }), ask('tr', { cache: 'no-store' }), ask('tr', { cache: 'no-store' })]);
};

exports.stale = () => json(fetch(url('stale'), { next: { revalidate: 1 } }));

/** The signal is for a call that takes too long. This one is over by then. */
exports.abort = async () => {
  await json(fetch(url('abort'), { next: { revalidate: 60 } }));
  const controller = new AbortController();
  const res = await fetch(url('abort'), { next: { revalidate: 60 }, signal: controller.signal });
  controller.abort();
  return res.json();
};

/** A copy of an answer has headers of its own, and can change them. */
exports.headers = async () => {
  const res = await fetch(url('headers'), { cache: 'force-cache' });
  const copy = res.clone();
  copy.headers.set('x-copy', '1');
  return [res.headers.has('x-copy'), copy.headers.get('x-copy')];
};

exports.odd = async () => {
  const notAUrl = {
    toString() {
      throw new Error('no url');
    },
  };
  try {
    await fetch(notAUrl);
  } catch (err) {
    return `turned down: ${err.message}`;
  }
};

/** What test runners do. */
exports.testRunner = async () => {
  const mocked = mock.method(globalThis, 'fetch', async () => Response.json('from the test'));
  const answer = await json(fetch(url('test')));
  mocked.mock.restore();
  return [answer, await json(fetch(url('after-test')))];
};

/** Some libraries put a fetch of their own over the one they find, by defining it anew. */
function mockFetch() {
  const real = globalThis.fetch;
  const value = async (input, init) => {
    const target = String(input.url ?? input);
    if (target.includes('mocked')) return Response.json('mocked');
    if (target.includes('moved')) return real(target.replace('moved', 'found'), init);
    if (target.includes('down')) return real('http://127.0.0.1:1/?call=down', init).catch(() => Response.json('fallback'));
    return real(input, init);
  };
  Object.defineProperty(globalThis, 'fetch', { value, enumerable: true, configurable: true });
}

if (process.env.MOCKS === 'first') exports.register = mockFetch;
exports.startMocks = () => void mockFetch();

/** Other ways to put one over it, before Next.js does: with all that is on the first one, or after a look for Next.js. */
if (process.env.OVER) {
  exports.register = () => {
    const real = globalThis.fetch;
    const mine = (input, init) => real(input, init);
    exports.keys = () => Object.keys(real);
    if (process.env.OVER === 'copied') Object.assign(mine, real);
    if (process.env.OVER === 'looked' && real.__nextPatched) throw new Error('Next.js was first');
    if (process.env.OVER === 'looked') globalThis.fetch = mine;
    else Object.defineProperty(globalThis, 'fetch', { value: mine, writable: true, enumerable: true, configurable: true });
  };
}

exports.mocks = () => Promise.all(['mocked', 'mocked', 'moved', 'down', 'sent'].map((name) => json(fetch(url(name)))));
