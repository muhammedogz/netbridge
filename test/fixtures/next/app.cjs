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

/** Different queries, all to one url. */
exports.graphql = () => {
  const ask = (query, next) => json(fetch(url('graphql', 'echo'), { method: 'POST', body: JSON.stringify({ query }), next }));
  return Promise.all([ask('query Me { me }', { revalidate: 0 }), ask('query Menu { menu }', { revalidate: 60 })]);
};

exports.stale = () => json(fetch(url('stale'), { next: { revalidate: 1 } }));

/** The signal is for a call that takes too long. This one is over by then. */
exports.abort = async () => {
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

exports.mocks = () => Promise.all(['mocked', 'mocked', 'moved', 'down', 'sent'].map((name) => json(fetch(url(name)))));
