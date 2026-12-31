/** What differs between two calls (src/compare.ts), and which call is worth comparing with. */
import { createRequire } from 'module';
import path from 'path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROOT } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { compareCalls, comparable, comparisonText, excerpt, lastGood } = require(path.join(ROOT, 'dist', 'compare.js'));

let n = 0;
const call = (over = {}) => ({
  id: `c${++n}`,
  source: 'fetch',
  method: 'GET',
  url: 'https://api.test/v1/orders',
  state: 'done',
  status: 200,
  ts: 1_700_000_000_000 + n * 1000,
  durationMs: 100,
  pid: 1,
  reqHeaders: {},
  resHeaders: {},
  ...over,
});
const json = { 'content-type': 'application/json' };
const sent = (body, over = {}) => call({ method: 'POST', reqHeaders: json, reqBody: typeof body === 'string' ? body : JSON.stringify(body), ...over });
/** Differences as `part name: before -> after`. */
const found = (a, b) =>
  compareCalls(a, b).differences.map((d) => `${d.part}${d.name && ` ${d.name}`}: ${d.before ?? '(none)'} -> ${d.after ?? '(none)'}`);
const token = (claims, over = {}) => ({ header: 'authorization', scheme: 'Bearer', jose: { alg: 'RS256' }, claims, ...over });
const withToken = (claims, over = {}) => call({ reqHeaders: { authorization: '«redacted»' }, reqTokens: [token(claims)], ...over });

describe('what differs between two calls', () => {
  it('is nothing for equal ones', () => {
    assert.deepEqual(compareCalls(sent({ a: 1 }), sent({ a: 1 })), { differences: [], quiet: [], hidden: [], notes: [], more: 0 });
  });

  it('has the method, the url, the query and the outcome', () => {
    assert.deepEqual(found(call({ url: 'https://api.test/users/1?page=1&q=a%20b' }), call({ url: 'https://api.test/users/2?page=2&q=a+b&x', method: 'HEAD', status: 404 })), [
      'method: GET -> HEAD',
      'url: https://api.test/users/1 -> https://api.test/users/2',
      'query page: 1 -> 2',
      'query x: (none) -> ',
      'status: 200 -> 404',
    ]);
    assert.deepEqual(found(call(), call({ state: 'error', status: undefined, error: 'ECONNREFUSED' })), ['status: 200 -> ECONNREFUSED']);
    assert.deepEqual(found(call({ url: 'http://a.test/?t=1&t=2' }), call({ url: 'http://a.test/?t=1' })), ['query t: 1, 2 -> 1']);
  });

  it('has the headers, and names those that differ every time apart', () => {
    const a = call({ reqHeaders: { 'x-tenant': 'acme', 'x-request-id': '1' }, resHeaders: { date: 'Mon', etag: 'x', server: 'a' } });
    const b = call({ reqHeaders: { 'x-request-id': '2' }, resHeaders: { date: 'Tue', server: 'b' } });
    assert.deepEqual(found(a, b), ['request header x-tenant: acme -> (none)', 'response header server: a -> b']);
    assert.deepEqual(compareCalls(a, b).quiet, ['x-request-id', 'date', 'etag']);
  });

  it('shows a request id that only one of them sent', () => {
    assert.deepEqual(found(call({ reqHeaders: { 'x-request-id': '1' } }), call()), ['request header x-request-id: 1 -> (none)']);
  });

  it('says which headers it cannot compare', () => {
    const hidden = () => call({ reqHeaders: { cookie: '«redacted»' } });
    assert.deepEqual(compareCalls(hidden(), hidden()), { differences: [], quiet: [], hidden: ['cookie'], notes: [], more: 0 });
    assert.deepEqual(found(hidden(), call()), ['request header cookie: «redacted» -> (none)']);
  });

  it('compares tokens by their claims, and by whether they had expired', () => {
    const at = 1_700_000_000;
    const a = withToken({ aud: 'orders', scope: 'read write', iat: at, exp: at + 9000, jti: '1' });
    const b = withToken({ aud: 'account', scope: 'read write', iat: at - 9000, exp: at - 60, jti: '2' });
    const all = compareCalls(a, b);
    assert.deepEqual(all.hidden, []);
    assert.deepEqual(all.differences.map((d) => [d.part, d.name]), [['token', 'aud'], ['token', 'validity']]);
    assert.match(all.differences[1].after, /^expired /);
    assert.equal(all.differences[0].before, '"orders"');
  });

  it('tells a token from none, and from one that is no JWT', () => {
    assert.deepEqual(found(withToken({ sub: 'a' }), call()), ['request header authorization: Bearer JWT -> (none)']);
    assert.deepEqual(found(withToken({ sub: 'a' }), call({ reqHeaders: { authorization: '«redacted»' } })), ['request header authorization: Bearer JWT -> «redacted»']);
  });

  it('says which token it is about when a call has more than one', () => {
    const two = (...audiences) =>
      call({
        reqHeaders: { authorization: '«redacted»', 'x-id-token': '«redacted»' },
        reqTokens: [token({ aud: audiences[0] }), token({ aud: audiences[1] }, { header: 'x-id-token', scheme: undefined })],
      });
    assert.deepEqual(found(two('orders', 'web'), two('account', 'mobile')), [
      'token authorization aud: "orders" -> "account"',
      'token x-id-token aud: "web" -> "mobile"',
    ]);
    assert.deepEqual(found(two('orders', 'web'), withToken({ aud: 'account' })), [
      'token authorization aud: "orders" -> "account"',
      'request header x-id-token: JWT -> (none)',
    ]);
  });

  it('tells the key of a DPoP proof, and not its nonce', () => {
    const proof = (x, nonce) =>
      call({
        reqHeaders: { authorization: '«redacted»', dpop: '«redacted»' },
        reqTokens: [token({ sub: 'a' }, { scheme: 'DPoP' }), token({ htm: 'GET', nonce }, { header: 'dpop', scheme: undefined, jose: { alg: 'ES256', jwk: { kty: 'EC', x } } })],
      });
    assert.deepEqual(found(proof('k1', '1'), proof('k2', '2')), ['token dpop jwk.x: "k1" -> "k2"']);
    assert.deepEqual(found(proof('k1', '1'), proof('k1', '2')), []);
    assert.deepEqual(found(withToken({ nonce: '1' }), withToken({ nonce: '2' })), ['token nonce: "1" -> "2"']);
  });

  it('goes through a nested claim, whatever the order of its keys', () => {
    const roles = (realm_access) => withToken({ realm_access });
    assert.deepEqual(found(roles({ a: 1, b: 2 }), roles({ b: 2, a: 1 })), []);
    assert.deepEqual(found(roles({ roles: ['user'] }), roles({ roles: ['user', 'admin'] })), ['token realm_access.roles[1]: (none) -> "admin"']);
  });

  it('goes through JSON field by field, and keeps what JSON.parse would round', () => {
    assert.deepEqual(found(sent('{"id":9007199254740993,"price":10.00,"items":[{"qty":2}],"a b":1}'), sent('{"price":10,"id":9007199254740992,"items":[{"qty":"2"}],"a b":2}')), [
      'request body id: 9007199254740993 -> 9007199254740992',
      'request body price: 10.00 -> 10',
      'request body items[0].qty: 2 -> "2"',
      'request body ["a b"]: 1 -> 2',
    ]);
    assert.deepEqual(found(sent('{"a":1,"b":null}'), sent('{ "b": null, "a": 1 }')), []);
  });

  it('is not misled by the names of an object of JavaScript', () => {
    assert.deepEqual(found(sent('{"a":1,"__proto__":{"x":1}}'), sent('{"a":1,"toString":2}')), [
      'request body __proto__: {"x":1} -> (none)',
      'request body toString: (none) -> 2',
    ]);
  });

  it('finds the item that was added to a list', () => {
    assert.deepEqual(found(sent([1, 2, 3]), sent([0, 1, 2, 3])), ['request body [0]: (none) -> 0']);
    assert.deepEqual(found(sent([{ id: 1, n: 'a' }, { id: 2, n: 'b' }]), sent([{ id: 3, n: 'c' }, { id: 1, n: 'a' }, { id: 2, n: 'x' }])), [
      'request body [id=2].n: "b" -> "x"',
      'request body [id=3]: (none) -> {"id":3,"n":"c"}',
    ]);
    assert.deepEqual(found(sent([{ id: 1 }, { id: 2 }]), sent([{ id: 2 }, { id: 1 }])), ['request body (order by id): 1, 2 -> 2, 1']);
  });

  it('shows two answers with nothing in common as a whole', () => {
    const answer = (status, resBody) => call({ status, resHeaders: json, resBody });
    assert.deepEqual(found(answer(200, '{"items":[],"total":0}'), answer(401, '{"error":"expired"}')), [
      'status: 200 -> 401',
      'response body: {"items":[],"total":0} -> {"error":"expired"}',
    ]);
  });

  it('compares forms by field, and text by line', () => {
    const form = (reqBody) => call({ method: 'POST', reqHeaders: { 'content-type': 'application/x-www-form-urlencoded' }, reqBody });
    assert.deepEqual(found(form('grant_type=password&scope=a+b'), form('grant_type=client_credentials&scope=a%20b')), [
      'request body grant_type: password -> client_credentials',
    ]);
    const text = (resBody) => call({ resHeaders: { 'content-type': 'text/plain' }, resBody });
    assert.deepEqual(found(text('a\nb\nc\nd'), text('a\nx\ny\nd')), ['response body lines 2-3: b\nc -> x\ny']);
    assert.deepEqual(found(text('a\nd'), text('a\nx\nd')), ['response body line 2: (none) -> x']);
  });

  it('takes no notice of the boundary of a multipart body', () => {
    const upload = (b, v) => call({ method: 'POST', reqHeaders: { 'content-type': `multipart/form-data; boundary=${b}` }, reqBody: `--${b}\r\nname="a"\r\n\r\n${v}\r\n--${b}--` });
    assert.deepEqual(found(upload('xyz1', '1'), upload('xyz2', '1')), []);
    assert.deepEqual(found(upload('xyz1', '1'), upload('xyz2', '2')), ['request body line 4: 1 -> 2']);
  });

  it('says what it knows of a body that is binary, cut or missing', () => {
    const image = (resBody) => call({ resHeaders: { 'content-type': 'image/png' }, resBody, resBodyEncoding: 'base64' });
    assert.deepEqual(found(image('AAAA'), image('AAAAAAAA')), ['response body: binary, 3 bytes -> binary, 6 bytes']);
    assert.deepEqual(found(image('AAAA'), image('AAAA')), []);
    const cut = compareCalls(sent('{"a":1,"b":"xx', { reqBodyTruncated: true, reqBodySize: 90 }), sent('{"a":2,"b":"xx', { reqBodyTruncated: true, reqBodySize: 90 }));
    assert.equal(cut.differences.length, 1);
    assert.match(cut.notes.join(), /request body was cut/);
    const lost = compareCalls(sent({ a: 1 }), call({ method: 'POST', reqHeaders: { ...json, 'content-length': '9' } }));
    assert.deepEqual(lost.differences.filter((d) => d.part === 'request body'), []);
    assert.match(lost.notes.join(), /request body .*not captured/);
  });

  it('stays readable and alive with a lot, or with deep nesting', () => {
    const many = compareCalls(sent(Array.from({ length: 500 }, (_, i) => i)), sent(Array.from({ length: 500 }, (_, i) => i + 1000)));
    assert.equal(many.differences.length + many.more, 500);
    assert.ok(many.differences.length <= 100);
    const deep = (v) => `${'['.repeat(50_000)}${v}${']'.repeat(50_000)}`;
    assert.equal(compareCalls(sent(deep(1)), sent(deep(2))).differences.length, 1);
  });

  it('does not judge an answer that has not come', () => {
    const pending = call({ state: 'pending', status: undefined, resHeaders: undefined });
    const { differences, notes } = compareCalls(call({ resHeaders: json, resBody: '{}' }), pending);
    assert.deepEqual(differences, []);
    assert.match(notes.join(), /still running/);
  });
});

describe('the call to compare with', () => {
  const at = (ts, over) => call({ ts, ...over });

  it('is the last one before it that went well, on the same path', () => {
    const [old, good, failed, other, bad, later] = [
      at(1000), at(2000), at(3000, { status: 500 }), at(3500, { url: 'https://api.test/v1/users' }), at(4000, { status: 401, url: 'https://api.test/v1/orders?page=2' }), at(5000),
    ];
    const all = [old, good, failed, other, bad, later];
    assert.equal(lastGood(all, bad), good);
    assert.equal(lastGood([failed, bad, later], bad), later);
    assert.equal(lastGood([failed, other, bad], bad), undefined);
    assert.deepEqual(comparable(all, bad), [old, good, failed, later]);
  });

  it('takes another id in the path when there is none with the same', () => {
    const [one, two] = [at(1000, { url: 'https://api.test/users/1' }), at(2000, { url: 'https://api.test/users/2' })];
    const bad = at(3000, { url: 'https://api.test/users/1', status: 500 });
    assert.equal(lastGood([one, two, bad], bad), one);
    assert.equal(lastGood([two, bad], bad), two);
    assert.equal(lastGood([at(1, { url: 'https://api.test/users/me' }), bad], bad), undefined);
  });

  it('is of the same GraphQL operation, and an answer of the backend', () => {
    const op = (query, over) => sent({ query }, { url: 'https://api.test/graphql', resHeaders: json, resBody: '{"data":{}}', ...over });
    const user = op('query GetUser { me }');
    const cart = op('query GetCart { cart }');
    const errors = op('query GetUser { me }', { resBody: '{"errors":[{"message":"no"}]}' });
    const bad = op('query GetUser { me }', { status: 500 });
    assert.equal(lastGood([user, cart, errors, bad], bad), user);
    assert.equal(lastGood([call({ mocked: 'm1', mockAction: 'response' }), call({ source: 'cache', cache: 'hit' }), call({ source: 'inbound' })], call({ status: 500 })), undefined);
  });
});

describe('the words of a comparison', () => {
  it('show long values where they differ', () => {
    const long = 'x'.repeat(500);
    const [a, b] = excerpt(`${long}1`, `${long}2`, 60);
    assert.notEqual(a, b);
    assert.ok(a.length <= 62 && a.startsWith('…'));
    assert.deepEqual(excerpt('a', undefined, 60), ['a', undefined]);
  });

  it('can be pasted into a chat', () => {
    const a = call({ id: 'good', reqHeaders: { 'x-tenant': 'acme', cookie: '«redacted»' } });
    const b = call({ id: 'bad', status: 401, reqHeaders: { cookie: '«redacted»' } });
    const text = comparisonText(a, b);
    assert.match(text, /GET https:\/\/api\.test\/v1\/orders/);
    assert.match(text, /request header x-tenant: acme -> \(none\)/);
    assert.match(text, /status: 200 -> 401/);
    assert.match(text, /cookie/);
  });
});
