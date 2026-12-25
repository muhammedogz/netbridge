/**
 * netbridge filter test: the UI's filter language (ui-src/src/filter.ts).
 *
 * Covers: parsing, free-text include/exclude, keyed terms and aliases,
 * combinations, empty/incomplete/odd input, case handling, chips, and
 * seeding the filter from --hide.
 */
import { test } from 'node:test';
import nodeAssert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { parseFilter, matchesFilter, matchesStructured, exclusionTerm, withExclusions } = loadUi('filter.ts');

function assert(cond, label) {
  nodeAssert.ok(cond, label);
}
function eq(actual, expected, label) {
  nodeAssert.deepStrictEqual(JSON.parse(JSON.stringify(actual ?? null)), JSON.parse(JSON.stringify(expected ?? null)), label);
}

// --- fixture rows -----------------------------------------------------------
let seq = 0;
const row = (name, fields) => ({
  name,
  id: String(++seq),
  seq,
  ts: 0,
  source: 'fetch',
  method: 'GET',
  state: 'done',
  status: 200,
  ...fields,
});

const ROWS = [
  // OpenTelemetry exports to a local collector: the noise to hide
  row('traces', {
    method: 'POST',
    url: 'http://localhost:4318/v1/traces',
    source: 'http',
    reqBody: 'CgQKAgoA',
    reqBodyEncoding: 'base64',
  }),
  row('metrics', { method: 'POST', url: 'http://localhost:4318/v1/metrics', source: 'http' }),
  // mentions the collector only in its response body
  row('config', {
    url: 'http://config.internal/otel',
    resBody: '{"endpoint":"http://localhost:4318"}',
    resBodyEncoding: 'utf8',
  }),
  row('users', {
    url: 'https://api.example.com/users?page=2',
    resHeaders: { 'content-type': 'application/json' },
    resBody: '{"Order_ID": 42}',
    resBodyEncoding: 'utf8',
  }),
  row('created', {
    method: 'POST',
    url: 'https://api.example.com/orders',
    status: 201,
    reqBody: '{"sku":"A-1"}',
    reqBodyEncoding: 'utf8',
  }),
  row('deleted', { method: 'DELETE', url: 'https://api.example.com/orders/9', status: 404 }),
  row('upstream', { url: 'https://pay.example.com/charge', status: 502 }),
  row('slow', { url: 'https://slow.example.com/', state: 'pending', status: undefined }),
  row('refused', { url: 'http://localhost:9/', state: 'error', status: undefined, error: 'ECONNREFUSED' }),
  // base64 body whose raw text contains "b3JkZXJfaWQ" (base64 of "order_id")
  row('logo', { url: 'https://cdn.example.com/logo.png', resBody: 'b3JkZXJfaWQ=', resBodyEncoding: 'base64' }),
];
const ALL = ROWS.map((r) => r.name);
const visible = (query) => {
  const terms = parseFilter(query);
  return ROWS.filter((r) => matchesFilter(r, terms)).map((r) => r.name);
};
const allBut = (...names) => ALL.filter((n) => !names.includes(n));

// --- parsing ----------------------------------------------------------------
test('parsing', () => {
const term = (key, value, negate = false) => ({ key, value, negate });
const keys = (query) => parseFilter(query).map((t) => t.key);
eq(parseFilter(''), [], 'empty query has no terms');
eq(parseFilter('  \t\n '), [], 'whitespace-only query has no terms');
eq(parseFilter('Order_ID'), [term(null, 'order_id')], 'plain term, lower-cased');
eq(parseFilter('-LocalHost:4318'), [term(null, 'localhost:4318', true)], 'unknown key is plain text; "-" negates');
eq(parseFilter('HOST:API.Example.com'), [term('host', 'api.example.com')], 'keyed term, lower-cased');
eq(keys('domain:a status-code:404'), ['host', 'status'], 'Chrome DevTools aliases domain: and status-code:');
eq(parseFilter('url:http://a:1/b'), [term('url', 'http://a:1/b')], 'value keeps the colons after the key');
eq(parseFilter('- host: -status: url:'), [], 'incomplete terms are ignored');
eq(parseFilter('--x'), [term(null, '-x', true)], 'only the first "-" negates');
eq(parseFilter(':x'), [term(null, ':x')], 'a leading colon is plain text');
eq(keys('constructor:x __proto__:y'), [null, null], 'Object.prototype names are not keys');
eq(keys('body method:get -host:x'), ['method', 'host', null], 'keyed terms sort before free text');
eq(parseFilter('host:=A.test'), [{ ...term('host', 'a.test'), exact: true }], '"=" takes the whole attribute');
eq(parseFilter('host:= =x'), [term(null, '=x')], '"=" is for keyed values, and needs one');

// --- free text --------------------------------------------------------------
});

test('free text', () => {
eq(visible(''), ALL, 'empty filter keeps every row');
eq(visible('   '), ALL, 'blank filter keeps every row');
eq(visible('-'), ALL, 'a lone "-" keeps every row');
eq(visible('order_id'), ['users'], 'matches a utf8 body');
eq(visible('ORDER_id'), ['users'], 'case-insensitive');
eq(visible('application/json'), ['users'], 'matches header values');
eq(visible('example.com orders'), ['created', 'deleted'], 'terms AND together');
eq(visible('b3JkZXJfaWQ'), [], 'base64 bodies are not searched');
eq(visible('econnrefused'), ['refused'], 'matches the error');
eq(visible('-localhost:4318'), allBut('traces', 'metrics', 'config'), '-term hides matches in bodies too');
for (const q of ['order_id', 'localhost', 'post', 'example.com']) {
  const shown = visible(q);
  const hidden = visible(`-${q}`);
  const partitions = shown.length + hidden.length === ALL.length && shown.every((n) => !hidden.includes(n));
  assert(partitions, `"${q}" and "-${q}" split the rows between them`);
}

// --- keyed terms ------------------------------------------------------------
});

test('keyed terms', () => {
eq(visible('-host:localhost:4318'), allBut('traces', 'metrics'), '-host: hides only requests to that host');
eq(visible('-HOST:LocalHost:4318'), allBut('traces', 'metrics'), 'keyed terms are case-insensitive');
eq(visible('domain:localhost:4318'), ['traces', 'metrics'], 'domain: is host:');
eq(visible('host:4318'), ['traces', 'metrics'], 'host: includes the port');
eq(visible('host:/v1'), [], 'host: does not look at the path');
eq(visible('host:=example.com'), [], 'host:= does not take a part of the host');
eq(visible('host:=api.example.com'), ['users', 'created', 'deleted'], 'host:= takes the whole host');
eq(visible('-host:=localhost:4318'), allBut('traces', 'metrics'), 'host:= can be negated');
eq(visible('path:/v1/'), ['traces', 'metrics'], 'path: matches the path');
eq(visible('path:page=2'), ['users'], 'path: includes the query string');
eq(visible('path:=/users'), ['users'], 'path:= takes the path whatever its query');
eq(visible('path:localhost'), [], 'path: does not look at the host');
eq(visible('url:localhost:4318'), ['traces', 'metrics'], 'url: ignores bodies');
eq(visible('method:post'), ['traces', 'metrics', 'created'], 'method: matches the method');
eq(visible('method:pos'), [], 'method: is an exact match');
eq(visible('-method:get'), ['traces', 'metrics', 'created', 'deleted'], '-method: hides a method');
eq(visible('status:404'), ['deleted'], 'status: exact code');
eq(visible('status:4xx'), ['deleted'], 'status: class with x wildcards');
eq(visible('status:20x'), allBut('deleted', 'upstream', 'slow', 'refused'), 'status: partial wildcard');
eq(visible('status:5'), ['upstream'], 'status: prefix');
eq(visible('status-code:502'), ['upstream'], 'status-code: is status:');
eq(visible('status:error'), ['refused'], 'status:error matches failed requests');
eq(visible('status:pending'), ['slow'], 'status:pending matches in-flight requests');
eq(visible('status:abc'), [], 'status: with a bad value matches nothing');
eq(visible('status:4xxx'), [], 'status: longer than a code matches nothing');
eq(visible('-status:abc'), ALL, '-status: with a bad value hides nothing');
eq(visible('source:http'), ['traces', 'metrics'], 'source: matches the capture wrapper');
eq(
  [row('odd', { url: 'not a url' })].filter((r) => matchesFilter(r, parseFilter('host:not path:url'))).length,
  1,
  'host: and path: fall back to the raw string for an unparseable url'
);

// --- combinations -----------------------------------------------------------
});

test('combinations', () => {
eq(visible('-host:localhost:4318 method:post'), ['created'], 'exclusion + keyed include');
eq(visible('-host:localhost:4318 -host:example.com'), ['config', 'refused'], 'several exclusions');
eq(visible('example.com -status:2xx'), ['deleted', 'upstream', 'slow'], 'free text + keyed exclusion');
eq(visible('-host:localhost:4318 api status:2xx order_id'), ['users'], 'mixed include/exclude/keyed/free text');
eq(visible('method:post method:get'), [], 'contradicting keyed terms match nothing');

// --- odd input never throws -------------------------------------------------
});

test('odd input', () => {
const ODD = [
  '(', '[', '*', '\\', '/(/', '%', '?', ':', '-:', '::::', 'host::::', 'status:%%', 'status:-1',
  ' ', 'é', '😀', 'x'.repeat(10000), 'constructor:x', '__proto__:x', 'toString:x', 'hasOwnProperty:x',
];
let threw = null;
for (const q of ODD) {
  try {
    for (const r of ROWS) {
      if (typeof matchesFilter(r, parseFilter(q)) !== 'boolean') throw new Error('non-boolean result');
    }
  } catch (err) {
    threw = `${JSON.stringify(q.slice(0, 20))}: ${err.message}`;
    break;
  }
}
assert(threw === null, `odd input never throws${threw ? ` (${threw})` : ''}`);
eq(visible('-constructor:x'), ALL, 'constructor:x is plain text');

// --- chips ------------------------------------------------------------------
});

test('chips', () => {
const chips = (methods = [], statuses = [], sources = []) => ({
  methods: new Set(methods),
  statuses: new Set(statuses),
  sources: new Set(sources),
});
const chipped = (f) => ROWS.filter((r) => matchesStructured(r, f)).map((r) => r.name);
eq(chipped(chips()), ALL, 'no chips keep every row');
eq(chipped(chips([], ['4xx', '5xx'])), ['deleted', 'upstream'], 'status chips OR together');
eq(chipped(chips(['POST'], [], ['http'])), ['traces', 'metrics'], 'chip groups AND together');
eq(chipped(chips([], ['error', 'pending'])), ['slow', 'refused'], 'error and pending chips');

// --- seeding from --hide -------------------------------------------------
});

test('seeding', () => {
eq(exclusionTerm('localhost:4318'), '-url:localhost:4318', 'plain pattern becomes a url exclusion');
eq(exclusionTerm('host:localhost:4318'), '-host:localhost:4318', 'keyed pattern is negated as given');
eq(exclusionTerm('method:OPTIONS'), '-method:OPTIONS', 'keyed pattern keeps its case');
eq(['', '  ', 'a b', '-x', 'host:'].map(exclusionTerm), Array(5).fill(null), 'unusable patterns give null');
eq(withExclusions('', ['localhost:4318']), '-url:localhost:4318', 'seeds an empty filter');
eq(
  withExclusions('method:post', ['localhost:4318', 'status:5xx']),
  '-url:localhost:4318 -status:5xx method:post',
  'goes in front of a saved filter'
);
const once = withExclusions('post', ['localhost:4318', 'method:options']);
eq(withExclusions(once, ['localhost:4318', 'method:options']), once, 'merging twice changes nothing');
eq(withExclusions('-URL:LOCALHOST:4318', ['localhost:4318']), '-URL:LOCALHOST:4318', 'present terms are not repeated');
eq(withExclusions('', ['a', 'a']), '-url:a', 'duplicate patterns are added once');
eq(withExclusions('post ', []), 'post ', 'no patterns leave the filter untouched');
eq(visible(withExclusions('', ['localhost:4318'])), allBut('traces', 'metrics'), 'seed hides only collector traffic');

});

test('op: matches GraphQL operations', () => {
  const rows = [
    row('getUser', { method: 'POST', url: 'https://api.test/graphql', gql: ['query GetUser'] }),
    row('addOrder', { method: 'POST', url: 'https://api.test/graphql', gql: ['mutation AddOrder', 'query Cart'] }),
    row('rest', { url: 'https://api.test/users' }),
  ];
  const shown = (query) => rows.filter((r) => matchesFilter(r, parseFilter(query))).map((r) => r.name);
  eq(shown('op:getuser'), ['getUser'], 'by name, case-insensitive');
  eq(shown('op:mutation'), ['addOrder'], 'by type');
  eq(shown('op:cart'), ['addOrder'], 'any operation of a batch');
  eq(shown('operation:query'), ['getUser', 'addOrder'], 'operation: alias');
  eq(shown('-op:getuser'), ['addOrder', 'rest'], 'negated');
  rows.push(row('getUserList', { method: 'POST', url: 'https://api.test/graphql', gql: ['query GetUserList'] }));
  eq(shown('op:=getuser'), ['getUser'], '= takes the whole name');
  eq(shown('op:=query'), ['getUser', 'addOrder', 'getUserList'], 'or the type');
  eq(shown('op:=user'), [], 'not a part of either');
});

test('gRPC calls, by how they ended and by what is in their messages', () => {
  const rpc = { method: 'POST', url: 'http://shop.test/shop.v1.Shop/GetProduct', source: 'grpc' };
  const rows = [
    // Its HTTP status is 200 all the same. The message is protobuf: { 1: 'Shoe' }
    row('missing', {
      ...rpc,
      grpc: { code: 5, message: 'No such product' },
      resHeaders: { 'content-type': 'application/grpc' },
      resBody: 'AAAAAAYKBFNob2U=',
      resBodyEncoding: 'base64',
      resTrailers: { 'x-reason': 'Sold-Out' },
    }),
    row('fine', { ...rpc, grpc: { code: 0 } }),
    row('nobody', { ...rpc, state: 'error', status: undefined, grpc: { code: 14 }, error: 'no connection' }),
    row('rest', { url: 'http://shop.test/products/9', status: 404 }),
  ];
  const shown = (query) => rows.filter((r) => matchesFilter(r, parseFilter(query))).map((r) => r.name);
  eq(shown('status:not_found'), ['missing'], 'the name of the code');
  eq(shown('status:un'), ['nobody'], 'or how it begins');
  eq([shown('status:404'), shown('status:4xx')], Array(2).fill(['missing', 'rest']), 'the HTTP status that says the same');
  eq([shown('status:200'), shown('status:ok')], [['fine'], ['fine']], 'and not the one that every call has');
  eq(shown('status:error'), ['nobody'], 'one without an answer');
  for (const text of ['NOT_FOUND', 'such product', 'sold-out', 'shoe']) eq(shown(text), ['missing'], `free text: ${text}`);
  const chip = (status) => rows.filter((r) => matchesStructured(r, { methods: new Set(), statuses: new Set([status]), sources: new Set() }));
  eq(['2xx', '4xx', 'error'].map((status) => chip(status).map((r) => r.name)), [['fine'], ['missing', 'rest'], ['nobody']], 'chips');
});

test('host: knows the port a url leaves out', () => {
  const rows = [
    row('http', { url: 'http://localhost/a' }),
    row('https', { url: 'https://localhost/a' }),
    row('8080', { url: 'http://localhost:8080/a' }),
  ];
  const shown = (query) => rows.filter((r) => matchesFilter(r, parseFilter(query))).map((r) => r.name);
  eq(shown('host:=localhost:80'), ['http'], 'the default of http');
  eq(shown('host:=localhost:443'), ['https'], 'and of https');
  eq(shown('host:=localhost'), ['http', 'https'], 'left out here too');
  eq(shown('-host:=localhost:8080'), ['http', 'https'], 'one that is written');
});

test('free text follows a row that changes in place', () => {
  const r = row('stream', { url: 'https://api.test/chat', state: 'pending', status: undefined });
  const hit = (query) => matchesFilter(r, parseFilter(query));
  eq([hit('done'), hit('don')], [false, false], 'nothing yet');
  Object.assign(r, { state: 'done', status: 200, resBody: 'all done' });
  eq([hit('done'), hit('don'), hit('done!')], [true, true, false], 'found once the body is in');
});

test('protobuf is read once, however much is typed', (t) => {
  const decode = t.mock.method(globalThis, 'atob');
  const headers = { 'content-type': 'application/x-protobuf' };
  const r = row('export', { url: 'http://localhost:4318/v1/traces', reqHeaders: headers, reqBody: btoa('\x0a\x05hello'), reqBodyEncoding: 'base64' });
  const hit = (query) => matchesFilter(r, parseFilter(query));
  eq([hit('h'), hit('he'), hit('hello'), hit('help'), hit('ell')], [true, true, true, false, true], 'what is in it is found');
  eq(decode.mock.callCount(), 1, 'read once');
  r.reqBody = btoa('\x0a\x05hills');
  eq([hit('hills'), hit('hello')], [true, false], 'and again when it changed');
});

test('from: matches the code a call was made from', () => {
  const api = { file: 'lib/api.ts', line: 6, column: 21, name: 'getJson' };
  const rows = [
    row('user', { url: 'https://api.test/user', stack: [api, { file: 'lib/user.ts', line: 7, name: 'getUser' }, { file: 'app/page.tsx', line: 12, name: 'Page' }] }),
    row('menu', { url: 'https://api.test/menu', source: 'cache', stack: [api, { file: 'app/layout.tsx', line: 5, name: 'Layout' }] }),
    row('got', { url: 'https://api.test/user.ts' }),
  ];
  const shown = (query) => rows.filter((r) => matchesFilter(r, parseFilter(query))).map((r) => r.name);
  eq(shown('from:lib/user'), ['user'], 'a file');
  eq(shown('from:api.ts'), ['user', 'menu'], 'any line on the way to the call');
  eq(shown('from:app/page.tsx:12'), ['user'], 'a line');
  eq(shown('from:app/page.tsx:1'), [], 'that very line');
  eq(shown('from:app/page.tsx:'), ['user'], 'a line that is still being typed');
  eq(shown('from:GetUser'), ['user'], 'a function');
  eq([shown('from:=page'), shown('from:=page.tsx'), shown('from:=app/page.tsx')], [['user'], [], ['user']], '= takes the whole name or path');
  eq(shown('-from:app/page.tsx'), ['menu', 'got'], 'negated');
  const inApp = (query) => rows.filter((r) => matchesFilter(r, parseFilter(query, '/Repo/apps/web'))).map((r) => r.name);
  eq(inApp('from:/Repo/apps/web/lib/user.ts:7'), ['user'], 'the full path an editor copies');
  eq(inApp('from:/Repo/apps/admin/lib/user.ts'), [], 'which is not that of the same file in another app');
  eq(inApp('-from:/Repo/apps/web/app/page.tsx'), ['menu', 'got'], 'negated as well');
  eq([inApp('from:lib/user'), inApp('from:=page')], [['user'], ['user']], 'all others work as before');
  eq(shown('user.ts'), ['got'], 'plain text looks elsewhere');
  eq(shown('source:cache'), ['menu'], 'and what a cache answered has a source of its own');
});
