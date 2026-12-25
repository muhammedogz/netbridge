/** What the UI says about the calls of one request (ui-src/src/findings.ts). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { buildTree } = loadUi('tree.ts');
const { callsOf, explain, failedAlone, failedCalls, findings } = loadUi('findings.ts');
const { callName, pathAndHost } = loadUi('names.ts');

const page = { id: 'page', source: 'inbound', method: 'GET', url: 'http://localhost:3000/', state: 'done', status: 200, ts: 600, durationMs: 600 };
let id = 0;
/** A call that ran from `start` to `end`. */
const call = (path, start, end, over = {}) => ({
  id: String(++id),
  source: 'fetch',
  method: 'GET',
  url: `https://api.test/v1/${path}`,
  parentId: 'page',
  state: 'done',
  status: 200,
  ts: end,
  durationMs: end - start,
  ...over,
});
const from = (file, line) => ({ stack: [{ file, line }] });
const short = (calls, request = page) => findings(request, buildTree([request, ...calls])).map((f) => f.text);
const long = (calls, now) => {
  const tree = buildTree([page, ...calls]);
  return findings(page, tree).map((f) => explain(f, tree, now));
};

describe('findings', () => {
  it('counts what ran in sequence, and names what ran twice', () => {
    const calls = [
      call('me', 0, 147, from('app/layout.js', 7)),
      call('me', 3, 154, from('app/page.js', 12)),
      call('products/42', 155, 312),
      call('prices?sku=42', 314, 460),
      call('reviews', 315, 594),
    ];
    assert.deepEqual(short(calls), ['3 in sequence', 'me called twice']);
    const [sequence, repeated] = long(calls);
    assert.match(sequence, /^3 waits in a row: 154 \+ 157 \+ 280 ms\. /);
    assert.match(sequence, /about 280 ms and not 591\.$/);
    assert.match(repeated, /`me` twice from `app\/layout\.js:7` and `app\/page\.js:12`/);
  });

  it('has nothing to say about calls side by side, or that a cache answered', () => {
    assert.deepEqual(short([call('a', 0, 100), call('b', 5, 90)]), []);
    assert.deepEqual(short([call('a', 0, 100), call('a', 200, 200, { source: 'cache', cache: 'hit' })]), []);
    assert.deepEqual(short([]), []);
  });

  it('takes an overlap of a moment for the wait it was', () => {
    const calls = [call('a', 0, 100), call('b', 95, 200)];
    assert.deepEqual(short(calls), ['2 in sequence']);
    assert.match(long(calls)[0], /^2 waits in a row: 100 \+ 105 ms/);
  });

  it('sums up when there is a lot', () => {
    const chain = Array.from({ length: 40 }, (_, i) => call(`p${i}`, i * 100, i * 100 + 90));
    assert.match(long(chain)[0], /^40 waits in a row: 3600 ms together, the longest 90 ms\. /);
    const pairs = [call('a', 0, 9), call('a', 0, 9), call('b', 0, 9), call('b', 0, 9), call('b', 0, 9)];
    assert.deepEqual(short(pairs), ['a and 1 more repeated']);
    assert.match(long(pairs)[0], /`a` twice; `b` 3 times\./);
  });

  it('advises to make a call once only where it reads, and says what it could not see', () => {
    const twice = (over) => long([call('orders', 0, 9, over), call('orders', 0, 9, over)])[0];
    const once = /call could do/;
    assert.match(twice({}), /One call could do, with its answer shared, unless the code needs a fresh answer each time\.$/);
    assert.match(twice({ method: 'POST', gql: ['query Orders'] }), once);
    for (const over of [{ method: 'POST' }, { method: 'PUT' }, { method: 'PUT', gql: ['query A'] }, { method: 'PATCH' }, { method: 'DELETE' }, { method: 'POST', source: 'grpc' }, { method: 'POST', gql: ['query A', 'mutation B'] }, { method: 'POST', gql: ['query A'], reqBody: '{"operationName":"A","extensions":{"persistedQuery":{}}}' }]) {
      assert.doesNotMatch(twice(over), once);
      assert.match(twice(over), /These calls may change something each time/);
    }
    const mixed = long([call('me', 0, 9), call('me', 0, 9), call('a', 0, 9, { method: 'POST' }), call('a', 0, 9, { method: 'POST' })])[0];
    assert.match(mixed, /For those that only read, one call could do.*The others may change something/);
    assert.match(twice({ reqHeaders: { authorization: '«redacted»' } }), /Header values that are hidden here could differ\.$/);
  });

  it('does not take calls for another tenant or user for the same', () => {
    const tenant = (id) => ({ reqHeaders: { 'x-tenant-id': id } });
    assert.deepEqual(short([call('me', 0, 9, tenant('a')), call('me', 0, 9, tenant('b'))]), []);
    assert.deepEqual(short([call('me', 0, 9, tenant('a')), call('me', 0, 9, tenant('a'))]), ['me called twice']);
  });

  it('counts a pending call up to now', () => {
    const calls = [call('a', 0, 100), call('b', 100, 0, { state: 'pending', ts: 100, durationMs: undefined, status: undefined })];
    assert.match(long(calls, 350)[0], /^2 waits in a row so far: 100 \+ 250 ms/);
  });

  it('says how calls failed', () => {
    const calls = [
      call('stock', 9, 10, { state: 'error', status: undefined, error: 'ECONNREFUSED' }),
      call('coupons', 0, 10, { status: 503 }),
      call('graphql', 10, 20, { gql: ['query Related'], gqlErrors: ['no'] }),
      call('fine', 10, 20),
    ];
    const tree = buildTree([page, ...calls]);
    const failed = failedCalls(page, tree);
    assert.equal(failed.text, '3 failed');
    assert.equal(
      explain(failed, tree),
      '`coupons` answered 503, `stock` got no answer (ECONNREFUSED), `Related` answered 200 with 1 GraphQL error.'
    );
    assert.deepEqual(callsOf(page, tree).map((c) => c.id), [calls[1], calls[0], calls[2], calls[3]].map((c) => c.id));
    assert.equal(failedCalls(page, buildTree([page, call('fine', 0, 1)])), null);
  });

  it('tells a request that failed on its own', () => {
    const crashed = { ...page, status: 500 };
    const alone = (calls, r = crashed) => failedAlone(r, buildTree([r, ...calls]));
    assert.equal(alone([call('a', 0, 1), call('b', 0, 1)]), 'Answered 500, but all 2 calls succeeded: look in your own code');
    assert.equal(alone([call('a', 0, 1)]), 'Answered 500, but its call succeeded: look in your own code');
    // One that left the buffer may be the one that failed.
    assert.equal(alone([call('a', 0, 1)], { ...crashed, callsDropped: 1 }), '');
    assert.equal(alone([call('a', 0, 1, { status: 503 })]), '');
    assert.equal(alone([]), '');
    assert.equal(alone([call('a', 0, 1)], page), '');
  });
});

describe('the name of a call', () => {
  it('is the last part of its path', () => {
    const name = (url, gql) => callName({ url, gql });
    assert.equal(name('https://api.test/v1/products/42'), 'products/42');
    assert.equal(name('https://api.test/v1/prices?sku=42'), 'prices?sku=42');
    assert.equal(name('https://api.test/users/'), 'users');
    assert.equal(name('https://api.test/'), 'api.test');
    assert.equal(name('https://api.test/graphql', ['query GetUser', 'query B']), 'GetUser +1');
    assert.equal(name('not a url'), 'not a url');
  });

  it('has the host apart, or the socket', () => {
    assert.deepEqual(pathAndHost('https://api.test:81/v1/a?b=1'), { path: '/v1/a?b=1', host: 'api.test:81' });
    assert.deepEqual(pathAndHost('http://unix:/run/app.sock:/v1/a'), { path: '/v1/a', host: 'unix:/run/app.sock' });
    assert.deepEqual(pathAndHost('nonsense'), { path: 'nonsense', host: '' });
  });
});
