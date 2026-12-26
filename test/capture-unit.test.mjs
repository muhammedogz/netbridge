/**
 * Unit tests for capture-layer helpers, loaded from the build. Requiring these
 * modules patches nothing (only patchHttp and its likes do) and, without
 * NETBRIDGE_PORT, emits nothing.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import path from 'path';
import zlib from 'zlib';
import { ROOT } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { patchGrpc } = require(path.join(ROOT, 'dist', 'capture', 'grpc.js'));
const { buildUrl } = require(path.join(ROOT, 'dist', 'capture', 'http.js'));
const { asJson } = require(path.join(ROOT, 'dist', 'capture', 'json.js'));
const {
  mergeEvent,
  entrySize,
  callKey,
  decodeJwt,
  mockMatches,
  normalizeMockRule,
  normalizeMockRules,
  callSteps,
  codePlace,
  duplicateCounts,
  hidesAsker,
  REDACTED,
  madeFrom,
  seenFrom,
  startedAt,
  tokensInHeaders,
  claimTime,
  tokenTiming,
  graphqlOperations,
  graphqlErrors,
  inboundKind,
  hostStats,
  noBody,
  responseSize,
} = require(path.join(ROOT, 'dist', 'protocol.js'));
const { BodyCollector, ChunkTimeline, MessageCollector, errorText, parseHeaderBlock, sanitizeHeaders } = require(
  path.join(ROOT, 'dist', 'capture', 'shared.js')
);
const { decompressBody, encodeBody, readBody } = require(path.join(ROOT, 'dist', 'bodies.js'));
const { parseBytes } = require(path.join(ROOT, 'dist', 'limits.js'));
const { encodeBodyText, encodeText } = require(path.join(ROOT, 'dist', 'charset.js'));

describe('buildUrl', () => {
  const cases = [
    ['string url', 'http', ['http://a.test/x?y=1'], 'http://a.test/x?y=1', 'GET'],
    ['URL + options', 'https', [new URL('https://a.test/x'), { method: 'post' }], 'https://a.test/x', 'POST'],
    ['options, default port dropped', 'https', [{ host: 'a.test', port: 443, path: '/p' }], 'https://a.test/p', 'GET'],
    ['options, custom port kept', 'http', [{ hostname: 'a.test', port: 8080, path: '/p' }], 'http://a.test:8080/p', 'GET'],
    ['options.protocol wins', 'http', [{ protocol: 'https:', host: 'a.test' }], 'https://a.test/', 'GET'],
    ['IPv6 literal gets brackets', 'http', [{ host: '::1', port: 3000, path: '/v6' }], 'http://[::1]:3000/v6', 'GET'],
    ['bracketed IPv6 kept', 'http', [{ hostname: '[::1]', port: 3000 }], 'http://[::1]:3000/', 'GET'],
    [
      'unix socket',
      'http',
      [{ socketPath: '/var/run/docker.sock', path: '/containers/json' }],
      'http://unix:/var/run/docker.sock:/containers/json',
      'GET',
    ],
    ['no host defaults to localhost', 'http', [{ path: '/p' }], 'http://localhost/p', 'GET'],
    // Next to a url, the options win over its parts, as in Node.
    [
      'options over a url',
      'http',
      ['http://a.test/x', { hostname: 'b.test', port: 81, path: '/y', method: 'put' }],
      'http://b.test:81/y',
      'PUT',
    ],
    ['user and password left out', 'https', ['https://me:secret@a.test/x'], 'https://a.test/x', 'GET'],
    ['through a forward proxy', 'http', [{ host: 'proxy.test', port: 3128, path: 'http://me:pw@a.test/x' }], 'http://a.test/x', 'GET'],
  ];
  for (const [label, protocol, args, url, method] of cases) {
    it(label, () => assert.deepEqual(buildUrl(protocol, args), { url, method }));
  }

  it('throws where Node does', () => {
    assert.throws(() => buildUrl('http', ['/relative']), { code: 'ERR_INVALID_URL' });
  });
});

describe('bodies', () => {
  const LIMIT = 256 * 1024;
  const collect = (chunks, ...about) => {
    const c = new BodyCollector();
    for (const chunk of chunks) c.push(...[chunk].flat());
    return readBody(c.raw(...about));
  };

  it('are copied as they pass, in the encoding they were written in', () => {
    const reused = Buffer.from('one ');
    const c = new BodyCollector();
    c.push(reused);
    c.push(reused.fill('two '));
    c.push('7468726565', 'hex');
    c.push(undefined);
    assert.deepEqual(readBody(c.raw()), { body: 'one two three', encoding: 'utf8' });
    assert.deepEqual(collect([]), {});
  });

  it('are cut at the limit, and tell how long they were', () => {
    const { body, truncated, size } = collect(['x'.repeat(LIMIT - 1), 'yz', 'more']);
    assert.equal(body, `${'x'.repeat(LIMIT - 1)}y`);
    assert.deepEqual([truncated, size], [true, LIMIT + 5]);
  });

  it('stay text when cut inside a character, and are base64 when they are none', () => {
    const cut = Buffer.from('ab€').subarray(0, 4);
    assert.deepEqual(encodeBody(cut, true), { body: 'ab', encoding: 'utf8' });
    assert.equal(encodeBody(cut).encoding, 'base64');
    assert.equal(encodeBody(Buffer.from('a\u0000b')).encoding, 'base64');
    assert.deepEqual(encodeBody(Buffer.from([0xe9]), false, 'text/html; charset="windows-1252"'), {
      body: 'é',
      encoding: 'utf8',
      charset: 'windows-1252',
    });
    assert.equal(encodeBody(Buffer.from([0xe9]), false, 'text/html; charset=nonsense').encoding, 'base64');
  });

  it('are decompressed, whole or not', () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `line ${i * 7919}`).join('\n');
    const encoders = { gzip: zlib.gzipSync, 'x-gzip': zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync };
    if (zlib.zstdCompressSync) encoders.zstd = zlib.zstdCompressSync;
    for (const [name, compress] of Object.entries({ ...encoders, Deflate: zlib.deflateRawSync })) {
      const raw = compress(text);
      const whole = decompressBody(raw, name, LIMIT);
      assert.equal(whole.data.toString(), text, name);
      assert.equal(whole.cut, false);
      const part = decompressBody(raw.subarray(0, raw.length >> 1), name, LIMIT);
      assert.ok(part.data.length > 1000 && text.startsWith(part.data.toString()), `${name}, cut`);
    }
    assert.equal(decompressBody(Buffer.from('plain after all'), 'gzip', LIMIT), null);
    assert.equal(decompressBody(Buffer.from('x'), 'unheard-of', LIMIT), null);
  });

  it('are unpacked as often as they were packed, the last coding first', () => {
    const text = 'packed twice '.repeat(500);
    const twice = zlib.brotliCompressSync(zlib.gzipSync(text));
    for (const encoding of ['gzip, br', 'GZIP,Br', 'identity, gzip, br']) assert.equal(decompressBody(twice, encoding, LIMIT)?.data.toString(), text, encoding);
    for (const encoding of ['br, gzip', 'unheard-of, br', 'gzip', 'identity', ', ', Array(6).fill('br').join()]) {
      assert.equal(decompressBody(twice, encoding, LIMIT), null, encoding);
    }
  });

  it('never unpack to much more than the limit', () => {
    const bomb = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024, 'a'));
    const { data, cut } = decompressBody(bomb, 'gzip', 1000);
    assert.ok(data.length >= 1000 && data.length <= 1024 * 1024, `${data.length} bytes`);
    assert.equal(cut, true);
    // Nothing shorter than all of it unpacks to anything here.
    assert.equal(decompressBody(zlib.brotliCompressSync(Buffer.alloc(16 * 1024 * 1024)), 'br', 1000), null);
  });

  it('have the size they had on the way, or more when decoded', () => {
    assert.equal(responseSize({ resBody: 'é' }), 2);
    assert.equal(responseSize({ resBody: 'AAE=', resBodyEncoding: 'base64' }), 2);
    assert.equal(responseSize({ resBody: 'kept', resBodySize: 5000 }), 5000);
    assert.equal(responseSize({ resBody: 'x'.repeat(900), resBodySize: 80 }), 900, 'only the compressed size is known');
  });

  it('of protobuf are bytes, also when they could be text', () => {
    const message = Buffer.from('\n\x03abc');
    assert.deepEqual(encodeBody(message, false, 'application/x-protobuf'), { body: message.toString('base64'), encoding: 'base64' });
    assert.equal(encodeBody(message, false, 'text/plain').encoding, 'utf8');
  });

  it('of gRPC have each message unpacked on its own', () => {
    const frame = (flag, data) => Buffer.concat([Buffer.from([flag, 0, 0, 0, data.length]), data]);
    const [one, two] = [Buffer.from('\n\x03one'), Buffer.from('\n\x03two')];
    const { body, encoding } = collect([frame(1, zlib.gzipSync(one)), frame(0, two)], 'gzip', 'application/grpc');
    assert.deepEqual([body, encoding], [Buffer.concat([frame(0, one), frame(0, two)]).toString('base64'), 'base64']);
  });

  it('say why there is none to show', () => {
    const done = { source: 'http', state: 'done', method: 'GET' };
    assert.equal(noBody({ ...done, resHeaders: {} }, 'response'), '(none)');
    assert.equal(noBody({ ...done, resHeaders: { 'content-length': '5' } }, 'response'), '(not captured)');
    assert.equal(noBody({ ...done, method: 'HEAD', resHeaders: { 'content-length': '5' } }, 'response'), '(none)');
    assert.equal(noBody({ ...done, state: 'pending' }, 'response'), '(not here yet)');
    assert.match(noBody({ source: 'inbound', state: 'done' }, 'request'), /inbound/);
  });
});

describe('charsets', () => {
  it('turn text back into the bytes it was read from', () => {
    const texts = { 'iso-8859-9': 'Şükrü ığ', 'koi8-r': 'Привет', shift_jis: '日本語テスト ｱ', gbk: '中文测试', 'euc-kr': '한국어' };
    for (const [charset, text] of Object.entries(texts)) {
      const bytes = encodeText(text, charset);
      assert.deepEqual(encodeBody(bytes, false, `text/plain; charset=${charset}`), { body: text, encoding: 'utf8', charset });
    }
    assert.equal(encodeText('Şükrü', 'iso-8859-9').toString('hex'), 'de fc 6b 72 fc'.replaceAll(' ', ''));
    assert.equal(encodeText('日', 'iso-8859-9'), undefined);
    assert.equal(encodeText('a', 'nonsense'), undefined);
  });

  it('give way to UTF-8, and the header says so, when the text no longer fits', () => {
    const sent = (text, type) => {
      const { bytes, headers } = encodeBodyText(text, { 'Content-Type': type });
      return [bytes.toString('latin1'), headers['Content-Type']];
    };
    assert.deepEqual(sent('Ş', 'text/xml; charset=ISO-8859-9'), ['\xde', 'text/xml; charset=ISO-8859-9']);
    assert.deepEqual(sent('日', 'text/xml; charset=ISO-8859-9'), ['\xe6\x97\xa5', 'text/xml; charset=utf-8']);
    assert.deepEqual(sent('é', 'text/xml'), ['\xc3\xa9', 'text/xml']);
  });
});

describe('sizes from the environment', () => {
  it('take a unit', () => {
    const cases = { 1000: 1000, '512KB': 524288, '2mb': 2097152, '1.5 k': 1536, '3MiB': 3145728, '1G': 1073741824, '10b': 10 };
    for (const [given, bytes] of Object.entries(cases)) assert.equal(parseBytes(given), bytes, given);
    for (const given of [undefined, '', 'lots', '-1', '1TB', '12abc']) assert.equal(parseBytes(given), undefined, given);
  });
});

describe('headers', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${b64({ alg: 'HS256' })}.${b64({ sub: '1' })}.c2ln`;

  it('hide whatever carries a credential, by name or by looks', () => {
    const names = `Authorization x-authorization Cookie Set-Cookie x-api-key X-Goog-Api-Key X-RapidAPI-Key apikey x-master-key
      dd-application-key Ocp-Apim-Subscription-Key private-token authtoken x-client-secret cb-access-passphrase x-password`;
    for (const name of names.split(/\s+/)) assert.deepEqual(sanitizeHeaders({ [name]: 'abc' }), { [name.toLowerCase()]: '«redacted»' });
    const values = { 'x-user': jwt, 'x-forwarded-auth': 'Bearer abc.def', 'x-upstream': 'Basic dXNlcjpwYXNz' };
    for (const [name, value] of Object.entries(sanitizeHeaders(values))) assert.equal(value, '«redacted»', name);
  });

  it('hide only the token where a value says more', () => {
    const { location, link } = sanitizeHeaders({ location: `https://app.test/cb?id_token=${jwt}&state=1`, link: `<${jwt}..>, b` });
    assert.equal(location, 'https://app.test/cb?id_token=«redacted»&state=1');
    assert.equal(link, '<«redacted»>, b');
  });

  it('show the rest as it came', () => {
    const shown = {
      'x-ratelimit-limit-tokens': '100',
      'idempotency-key': 'order-7',
      'x-cache-key': 'page:/shop',
      'sec-websocket-key': 'eA==',
      'x-token-id': '7',
      'www-authenticate': 'Bearer realm="api", error="invalid_token"',
      etag: 'eyJ',
      'x-names': 'eyJhello.world.x',
    };
    assert.deepEqual(sanitizeHeaders(shown), shown);
    assert.deepEqual(sanitizeHeaders({ accept: ['a', 'b'], 'x-n': 5, 'x-none': undefined }), { accept: 'a, b', 'x-n': '5' });
  });

  it('are read from a header block, repeated ones joined', () => {
    assert.deepEqual(parseHeaderBlock('Vary: a\r\nX-Url: http://x:1/\r\nvary: b\r\n\r\n'), { vary: 'a, b', 'x-url': 'http://x:1/' });
  });
});

describe('errorText', () => {
  it('says what went wrong underneath', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
    assert.equal(errorText(new TypeError('fetch failed', { cause: refused })), 'fetch failed: connect ECONNREFUSED 127.0.0.1:1');
    // localhost resolves to two addresses, and the error says nothing itself.
    const both = Object.assign(new AggregateError([refused, new Error('connect ECONNREFUSED ::1:1')], ''), { code: 'ECONNREFUSED' });
    assert.equal(errorText(both), 'connect ECONNREFUSED 127.0.0.1:1; connect ECONNREFUSED ::1:1');
    assert.equal(errorText(Object.assign(new Error(''), { code: 'EPIPE' })), 'EPIPE');
    assert.equal(errorText('stopped'), 'stopped');
  });

  it('leaves passwords out, and ends when a cause goes in circles', () => {
    assert.equal(errorText(new Error('no route to http://me:pw@a.test/x')), 'no route to http://a.test/x');
    const err = new Error('round');
    err.cause = new Error('and round', { cause: err });
    assert.match(errorText(err), /^round: and round/);
  });
});

describe('mergeEvent', () => {
  it('folds start and end into one entry with a state', () => {
    let e = mergeEvent(undefined, { id: 'a', phase: 'start', method: 'GET', url: 'http://x/' });
    assert.equal(e.state, 'pending');
    e = mergeEvent(e, { id: 'a', phase: 'end', status: 200 });
    assert.equal(e.state, 'done');
    assert.equal(e.method, 'GET');
    assert.equal(e.status, 200);
  });

  it('shows the status of a response still streaming, and ignores one that lands after the end', () => {
    let e = mergeEvent(undefined, { id: 'r', phase: 'start', ts: 100, method: 'GET', url: 'http://x/' });
    e = mergeEvent(e, { id: 'r', phase: 'response', ts: 100, status: 200, ttfbMs: 40 });
    assert.equal(e.state, 'pending');
    assert.equal(e.status, 200);
    e = mergeEvent(e, { id: 'r', phase: 'end', ts: 900, status: 200, durationMs: 800, ttfbMs: 40 });
    e = mergeEvent(e, { id: 'r', phase: 'response', ts: 100, status: 200, ttfbMs: 40 });
    assert.equal(e.state, 'done');
    assert.equal(e.ts, 900);
  });

  it('takes the real end of a call given up on', () => {
    let e = mergeEvent(undefined, { id: 'r', phase: 'start', method: 'GET', url: 'http://x/' });
    e = mergeEvent(e, { id: 'r', phase: 'end', status: 200, cancelled: true });
    e = mergeEvent(e, { id: 'r', phase: 'end', status: 200, resBody: 'all of it' });
    assert.deepEqual([e.state, e.cancelled, e.resBody], ['done', undefined, 'all of it']);
  });

  it('takes JSON for read to the end when it is whole', () => {
    const isCancelled = (resBody, type = 'application/json; charset=utf-8', more = {}) =>
      mergeEvent(undefined, { id: 'r', phase: 'end', status: 200, cancelled: true, resBody, resHeaders: { 'content-type': type }, ...more }).cancelled;
    assert.equal(isCancelled('{"id":1}'), undefined);
    assert.equal(isCancelled('\n[1, 2]\n', 'application/problem+json'), undefined);
    assert.equal(isCancelled('{"id":1'), true);
    assert.equal(isCancelled('12'), true, 'it may have more digits');
    assert.equal(isCancelled(''), true);
    assert.equal(isCancelled('{"id":1}', 'application/x-ndjson'), true, 'there may be more lines');
    assert.equal(isCancelled('{"id":1}', 'text/event-stream'), true);
    assert.equal(isCancelled('{"id":1}', undefined, { resBodyTruncated: true }), true);
    assert.equal(mergeEvent(undefined, { id: 'r', phase: 'end', cancelled: true, resBody: '{}' }).cancelled, true);
  });

  it('has how a gRPC call ended from its response, unless the client has told', () => {
    const answer = { status: 200, resHeaders: { 'content-type': 'application/grpc', 'grpc-status': '5' } };
    let e = mergeEvent(undefined, { id: 'g', phase: 'response', ...answer });
    assert.equal(e.grpc, undefined, 'not over yet');
    e = mergeEvent(e, { id: 'g', phase: 'end', ...answer, resTrailers: { 'grpc-status': '7' } });
    assert.deepEqual(e.grpc, { code: 7 });
    e = mergeEvent(undefined, { id: 'g', phase: 'end', ...answer, grpc: { code: 1 } });
    assert.deepEqual(e.grpc, { code: 1 });
  });

  it('keeps the error state and ignores unknown keys', () => {
    const e = mergeEvent(undefined, JSON.parse('{"id":"b","phase":"error","error":"x","__proto__":{"polluted":1},"junk":1}'));
    assert.equal(e.state, 'error');
    assert.equal(e.junk, undefined);
    assert.equal(e.polluted, undefined);
    assert.equal(Object.getPrototypeOf(e), Object.prototype);
  });
});

describe('JWTs', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${b64({ alg: 'ES256' })}.${b64({ sub: 'ş-ü', exp: 1 })}.sig`;

  it('decodes a signed JWT, unicode claims included', () => {
    assert.deepEqual(decodeJwt(jwt), { jose: { alg: 'ES256' }, claims: { sub: 'ş-ü', exp: 1 } });
    assert.equal(claimTime({ exp: 1 }, 'exp'), 1000);
  });

  it('ignores what is not one', () => {
    assert.equal(decodeJwt('not.a.jwt'), null);
    assert.equal(decodeJwt(`${b64({ typ: 'JWT' })}.${b64({ a: 1 })}.x`), null, 'no alg');
    assert.equal(decodeJwt(`${b64({ alg: 'dir', enc: 'A256GCM' })}.aaaa.bbbb.cccc.dddd`), null, 'JWE');
  });

  it('finds tokens in headers, bare or after a scheme, and skips cookies', () => {
    const found = tokensInHeaders({ Authorization: `DPoP ${jwt}`, 'x-id-token': jwt, cookie: `a=${jwt}`, accept: '*/*' });
    assert.deepEqual(
      found.map((t) => [t.header, t.scheme]),
      [
        ['authorization', 'DPoP'],
        ['x-id-token', undefined],
      ]
    );
    assert.equal(tokensInHeaders({ accept: '*/*' }), undefined);
  });
});

describe('tokenTiming', () => {
  const at = 1_000_000_000;
  const seconds = (offset) => (at + offset) / 1000;

  it('compares a token to the time of its call', () => {
    assert.deepEqual(tokenTiming({ exp: seconds(-300_000) }, at), { bad: 'token expired', text: 'expired 5 min before this call' });
    assert.deepEqual(tokenTiming({ exp: seconds(7_200_000) }, at), { text: 'valid for 2 h more at the time of this call' });
    assert.equal(tokenTiming({ nbf: seconds(600_000) }, at).bad, 'token not valid yet');
    assert.equal(tokenTiming({ sub: 'u1' }, at), null);
  });

  it('allows for clocks that differ a little, and for an exp that means never', () => {
    assert.equal(tokenTiming({ nbf: seconds(5000), exp: seconds(60_000) }, at).bad, undefined);
    assert.equal(tokenTiming({ exp: 2 ** 63 }, at), null);
    assert.equal(claimTime({ exp: 'soon' }, 'exp'), undefined);
  });
});

describe('inboundKind', () => {
  const inbound = (url, reqHeaders = {}) => ({ source: 'inbound', url, reqHeaders });
  it('tells Next.js request kinds apart', () => {
    assert.equal(inboundKind(inbound('http://l/x', { 'next-action': 'id', rsc: '1' })), 'action');
    assert.equal(inboundKind(inbound('http://l/x', { rsc: '1', 'next-router-prefetch': '1' })), 'prefetch');
    assert.equal(inboundKind(inbound('http://l/x?_rsc=abc')), 'navigation');
    assert.equal(inboundKind(inbound('http://l/x', { 'sec-fetch-dest': 'document' })), 'page');
    assert.equal(inboundKind(inbound('http://l/api/users')), 'api');
    assert.equal(inboundKind(inbound('http://l/x')), undefined);
    assert.equal(inboundKind({ source: 'fetch', url: 'http://l/api/x' }), undefined);
  });
});

describe('GraphQL', () => {
  const post = (body) => ({ method: 'POST', url: 'https://api.test/graphql', reqBody: JSON.stringify(body) });

  it('names operations', () => {
    assert.deepEqual(graphqlOperations(post({ query: 'query GetUser($id: ID!) { user(id: $id) { id } }' })), ['query GetUser']);
    assert.deepEqual(graphqlOperations(post({ query: '{ me { id } }' })), ['query (anonymous)']);
    assert.deepEqual(graphqlOperations(post({ query: '# create\nmutation { addOrder { id } }' })), ['mutation (anonymous)']);
    // operationName picks one of several, and its own keyword.
    const doc = 'fragment F on User { id } query A { me { ...F } } mutation B { x }';
    assert.deepEqual(graphqlOperations(post({ query: doc, operationName: 'B' })), ['mutation B']);
    assert.deepEqual(graphqlOperations(post([{ query: 'query A { a }' }, { query: 'query B { b }' }])), ['query A', 'query B']);
    assert.deepEqual(
      graphqlOperations(post({ operationName: 'Cached', extensions: { persistedQuery: { version: 1, sha256Hash: 'x' } } })),
      ['query Cached']
    );
    assert.deepEqual(
      graphqlOperations({ method: 'GET', url: 'https://api.test/graphql?query=query%20Q%20%7Ba%7D' }),
      ['query Q']
    );
    const persisted = encodeURIComponent('{"persistedQuery":{"version":1,"sha256Hash":"x"}}');
    assert.deepEqual(
      graphqlOperations({ method: 'GET', url: `https://api.test/graphql?operationName=GetUser&extensions=${persisted}` }),
      ['query GetUser']
    );
    assert.deepEqual(
      graphqlOperations({ ...post({}), reqBody: 'mutation Save { save }', reqHeaders: { 'content-type': 'application/graphql; charset=utf-8' } }),
      ['mutation Save']
    );
  });

  it('leaves other calls alone', () => {
    assert.equal(graphqlOperations(post({ query: 42 })), undefined);
    assert.equal(graphqlOperations(post({ search: 'query' })), undefined);
    assert.equal(graphqlOperations({ method: 'GET', url: 'https://api.test/search?q=x' }), undefined);
    assert.equal(graphqlOperations({ method: 'GET', url: 'https://api.test/search?query=shoes&extensions=no' }), undefined);
    // Other APIs have a "query" as well: SQL, PromQL, search words.
    for (const query of ['SELECT * FROM users', '{job="api"}', '{ job =~ "a|b" }', 'sum(rate(http_requests[5m]))', 'query performance tips']) {
      assert.equal(graphqlOperations(post({ query })), undefined, query);
    }
    for (const query of ['{ me }', '{me{id}}', '{ a b }', '{a,b}', '{ ...F }', '{ user(id: 1) { id } }', '{ alias: me { id } }']) {
      assert.deepEqual(graphqlOperations(post([null, { query }])), ['query (anonymous)'], query);
    }
  });

  it('is not fooled by comments and strings', () => {
    const doc = '# mutation Old { x }\nquery Load { find(text: "mutation Fake {") { id } }';
    assert.deepEqual(graphqlOperations(post({ query: doc })), ['query Load']);
  });

  it('reads the errors a 200 hides', () => {
    assert.deepEqual(graphqlErrors({ resBody: '{"data":null,"errors":[{"message":"denied"},{"code":1}]}' }), ['denied', '{"code":1}']);
    assert.equal(graphqlErrors({ resBody: '{"data":{"errors":1}}' }), undefined);
  });
});

describe('hostStats', () => {
  it('counts calls, failures and percentiles per host, busiest first', () => {
    const call = (url, durationMs, extra = {}) => ({ source: 'fetch', url, state: 'done', status: 200, durationMs, ...extra });
    const stats = hostStats([
      ...[10, 20, 30, 40, 1000].map((d) => call('https://a.test/x', d)),
      call('https://a.test/y', 5, { status: 503 }),
      call('https://b.test/', undefined, { state: 'error', status: undefined, durationMs: 7 }),
      call('https://b.test/', undefined, { state: 'pending', status: undefined }),
      call('http://localhost:3000/', 900, { source: 'inbound' }),
    ]);
    assert.deepEqual(
      stats.map((s) => [s.host, s.calls, s.failed, s.pending, s.p50, s.p95, s.max]),
      [
        ['a.test', 6, 1, 0, 20, 1000, 1000],
        ['b.test', 2, 1, 1, 7, 7, 7],
      ]
    );
  });
});

describe('hostStats and gRPC', () => {
  it('goes by the code: the HTTP status is 200 all the same', () => {
    const calls = [0, 5, 14].map((code) => ({ source: 'grpc', url: 'http://a.test/', state: 'done', status: 200, grpc: { code } }));
    assert.equal(hostStats(calls)[0].failed, 2);
  });
});

describe('hostStats and calls that did not go out', () => {
  const call = (extra) => ({ source: 'http', url: 'http://a.test/', state: 'done', status: 200, durationMs: 1, resBodySize: 10, ...extra });

  it('leaves out calls a rule answered, and counts those it only delayed', () => {
    const [stats] = hostStats([call(), ...['delay', 'response', 'fail'].map((mockAction) => call({ mockAction }))]);
    assert.deepEqual([stats.calls, stats.bytes], [2, 20]);
  });

  it('leaves out calls a cache answered', () => {
    const [stats] = hostStats([call(), call({ source: 'cache', cache: 'hit' })]);
    assert.deepEqual([stats.calls, stats.bytes], [1, 10]);
  });
});

describe('ChunkTimeline', () => {
  it('merges a long stream down, keeps its first piece and counts them all', () => {
    const t = new ChunkTimeline(Date.now());
    t.add(5);
    assert.deepEqual(t.fields(), {}, 'one piece is no timeline');
    t.add(1);
    assert.equal(t.fields().resPieces, undefined, 'nothing was merged yet');
    for (let i = 0; i < 999; i++) t.add(1);
    const { resChunks: points, resPieces } = t.fields();
    assert.ok(points.length <= 200, `${points.length} points`);
    assert.equal(points[0][1], 5);
    assert.equal(points.reduce((sum, [, bytes]) => sum + bytes, 0), 1005);
    assert.equal(resPieces, 1001);
  });
});

describe('entrySize', () => {
  it('counts bodies and headers', () => {
    const small = entrySize({ url: 'http://x/' });
    const big = entrySize({ url: 'http://x/', resBody: 'a'.repeat(1000), reqHeaders: { k: 'v'.repeat(100) } });
    assert.ok(big - small >= 1100);
  });
});

describe('the messages of a gRPC call', () => {
  const LIMIT = 256 * 1024;

  it('are JSON as protobuf writes it', () => {
    const long = { low: 7, high: 0, unsigned: false, toString: () => '7' };
    const given = {
      text: 'a "b"', yes: true, none: null, left: undefined, out: () => 1, list: [1, undefined, []], bytes: Buffer.from([0, 255]),
      long, big: 2n ** 60n, map: new Map([['k', { v: 1 }]]), when: new Date(0), empty: {}, numbers: [0.5, -1, Number.NaN, -Infinity],
    };
    assert.deepEqual(JSON.parse(asJson(given, LIMIT)), {
      text: 'a "b"', yes: true, none: null, list: [1, null, []], bytes: 'AP8=',
      long: '7', big: '1152921504606846976', map: { k: { v: 1 } }, when: '1970-01-01T00:00:00.000Z', empty: {}, numbers: [0.5, -1, 'NaN', '-Infinity'],
    });
    assert.deepEqual(['x', undefined, null].map((value) => asJson(value, LIMIT)), ['"x"', 'null', 'null']);
    // What isn't in the .proto file can still be on the object.
    const own = { id: 1, twice: [long, long] };
    own.self = own;
    assert.equal(asJson(own, LIMIT), '{"id":1,"twice":["7","7"],"self":"(circular)"}');
  });

  it('are written as far as there is room for them', () => {
    let read = 0;
    const many = Array.from({ length: 100_000 }, () => Object.defineProperty({}, 'id', { enumerable: true, get: () => ++read }));
    const whole = JSON.stringify(many.map((_, i) => ({ id: i + 1 })));
    const text = asJson(many, 1000);
    assert.ok(text.length >= 1000 && text.length < 1050 && read < 110, `${text.length} characters of ${read} messages`);
    assert.ok(whole.startsWith(text.slice(0, 1000)));
    for (const huge of ['x'.repeat(1e6), Buffer.alloc(1e6), { ['k'.repeat(10)]: ['x'.repeat(1e6)] }]) assert.ok(asJson(huge, 1000).length < 1500);
  });

  it('are kept up to the limit, and tell how long they were', () => {
    const collect = (isStream, ...messages) => {
      const all = new MessageCollector(isStream);
      for (const [size, message] of messages) all.add(size, (room) => asJson(message, room));
      return readBody(all.raw());
    };
    assert.deepEqual(collect(false, [5, { id: 1 }]), { body: '{"id":1}', encoding: 'utf8' });
    assert.deepEqual(collect(true, [5, { id: 1 }], [5, { id: 2 }]), { body: '[{"id":1},{"id":2}]', encoding: 'utf8' });
    assert.deepEqual(collect(true), {});
    const { body, truncated, size } = collect(true, [5, 'one'], [3 * LIMIT, 'x'.repeat(3 * LIMIT)], [1000, 'two']);
    assert.deepEqual([body.length, truncated], [LIMIT, true]);
    assert.ok(body.startsWith('["one","xxx') && Math.abs(size - 3 * LIMIT - 1000) < 20, `${size}`);
  });

  it('that are compressed one by one take no more memory than one body', () => {
    const frame = (data) => Buffer.concat([Buffer.from([1, 0, 0, data.length >> 8, data.length & 255]), data]);
    const small = frame(zlib.gzipSync(Buffer.alloc(LIMIT / 4, 'a')));
    const all = new BodyCollector();
    for (let i = 0; i < 400; i++) all.push(small);
    const before = process.memoryUsage().arrayBuffers;
    const { body, truncated, size } = readBody(all.raw('gzip', 'application/grpc'));
    assert.ok(process.memoryUsage().arrayBuffers - before < 20 * LIMIT);
    assert.deepEqual([truncated, size, Buffer.from(body, 'base64').length], [true, 400 * small.length, LIMIT]);
  });
});

describe('the setter that waits for grpc-js', () => {
  const NAME = 'getInterceptingCall';
  before(() => patchGrpc());
  after(() => delete Object.prototype[NAME]);

  it('is in nobody\'s way', () => {
    assert.deepEqual([{}[NAME], Object.keys({}), JSON.stringify({}), Object.assign({}, {})], [undefined, [], '{}', {}]);
    const mine = {};
    mine[NAME] = 5;
    assert.deepEqual(Object.getOwnPropertyDescriptor(mine, NAME), { value: 5, writable: true, enumerable: true, configurable: true });
    mine[NAME] = 6;
    assert.deepEqual(mine, { [NAME]: 6 });
  });

  it('leaves alone what a test has in place of the function', () => {
    const mocked = {};
    const mock = Object.assign((_one, _two) => 'mocked', { mockReturnValue() {} });
    mocked[NAME] = undefined;
    assert.deepEqual([Object.keys(mocked), mocked[NAME]], [[NAME], undefined]);
    mocked[NAME] = mock;
    assert.equal(mocked[NAME], mock);
    assert.deepEqual(Object.getOwnPropertyDescriptor(mocked, NAME), { value: mock, writable: true, enumerable: true, configurable: true });
  });

  it('takes the function of grpc-js, and has arguments it does not know go through as they are', () => {
    const [exports, copy] = [{}, {}];
    const original = (interceptors, ...args) => {
      if (interceptors.clientInterceptorProviders.length) throw new Error('its own');
      return [interceptors, ...args];
    };
    // Some versions begin with that.
    exports[NAME] = undefined;
    exports[NAME] = original;
    assert.notEqual(exports[NAME], original);
    copy[NAME] = exports[NAME];
    assert.equal(copy[NAME], exports[NAME], 'once');
    const args = [{ clientInterceptorProviders: [] }, {}, [], { getTarget: () => 'a.test' }];
    assert.ok(exports[NAME](...args).every((arg, i) => arg === args[i]));
    assert.throws(() => exports[NAME]({ clientInterceptorProviders: [1] }), /its own/);
  });
});

describe('quoting', () => {
  const { quoteNodeOption, quoteWindowsArg, takeRequires, windowsProgram } = require(path.join(ROOT, 'dist', 'quote.js'));

  it('takes the --require modules out of NODE_OPTIONS', () => {
    const given = `--inspect -r ./a.js --require="C:\\\\my app\\\\b.js" --title=x --require ${quoteNodeOption('/c "d"')} --require-module`;
    const { rest, modules } = takeRequires(given);
    assert.deepEqual(modules, ['./a.js', 'C:\\my app\\b.js', '/c "d"']);
    assert.deepEqual(rest.split(/\s+/), ['--inspect', '--title=x', '--require-module']);
    assert.deepEqual(takeRequires(''), { rest: '', modules: [] });
    // Inside of quotes it is a part of something else.
    assert.deepEqual(takeRequires('--title="a -r b" -r ./x.js'), { rest: '--title="a -r b"', modules: ['./x.js'] });
    assert.deepEqual(takeRequires('--title="a \\" -r b"'), { rest: '--title="a \\" -r b"', modules: [] });
    assert.deepEqual(takeRequires('-r a.js -r b.js', (name) => name === 'b.js'), { rest: '-r a.js', modules: ['b.js'] });
  });

  it('escapes backslashes and quotes for NODE_OPTIONS', () => {
    assert.equal(quoteNodeOption('C:\\Users\\me\\preload.js'), '"C:\\\\Users\\\\me\\\\preload.js"');
    assert.equal(quoteNodeOption('/a "b"/c'), '"/a \\"b\\"/c"');
  });

  const win = [
    ['plain', 'next', 'next'],
    ['empty', '', '""'],
    ['spaces', 'a b', '"a b"'],
    ['cmd metachars', 'a&b', '"a&b"'],
    ['inner quote', 'say "hi"', '"say \\"hi\\""'],
    ['backslashes before a quote', 'a\\"b', '"a\\\\\\"b"'],
    ['trailing backslash', 'C:\\dir with space\\', '"C:\\dir with space\\\\"'],
    ['backslash path, no quoting needed', 'C:\\dir\\x.mjs', 'C:\\dir\\x.mjs'],
  ];
  for (const [label, input, expected] of win) {
    it(`windows arg: ${label}`, () => assert.equal(quoteWindowsArg(input), expected));
  }

  it('starts a program on Windows without a shell, and only a program', () => {
    const files = ['C:\\node\\node.exe', 'C:\\app\\node_modules\\.bin\\next', 'C:\\app\\node_modules\\.bin\\next.cmd', 'C:\\tools\\next.exe'];
    const env = { Path: '"C:\\node";C:\\app\\node_modules\\.bin;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    const program = (command) => windowsProgram(command, env, (file) => files.some((f) => f.toLowerCase() === file.toLowerCase()));
    assert.equal(program('node')?.toLowerCase(), 'c:\\node\\node.exe');
    assert.equal(program('node.exe')?.toLowerCase(), 'c:\\node\\node.exe');
    assert.equal(program('C:\\node\\node')?.toLowerCase(), 'c:\\node\\node.exe');
    // The first match counts, as in cmd.exe: here a shim. `next` alone is a script for other shells.
    assert.equal(program('next'), undefined);
    assert.equal(program('echo'), undefined);
  });
});

describe('mock rule matching', () => {
  const rule = (over) => ({ id: 'r', enabled: true, method: '', url: '/users', ...over });

  it('matches a url substring, case-insensitively, for any method', () => {
    assert.equal(mockMatches(rule(), 'GET', 'https://api.test/USERS/1'), true);
    assert.equal(mockMatches(rule(), 'POST', 'https://api.test/users'), true);
    assert.equal(mockMatches(rule(), 'GET', 'https://api.test/orders'), false);
  });

  it('honors the method and the enabled flag', () => {
    assert.equal(mockMatches(rule({ method: 'POST' }), 'get', 'https://api.test/users'), false);
    assert.equal(mockMatches(rule({ method: 'POST' }), 'post', 'https://api.test/users'), true);
    assert.equal(mockMatches(rule({ enabled: false }), 'GET', 'https://api.test/users'), false);
  });

  it('treats * as a wildcard over the whole url, everything else literally', () => {
    const r = rule({ url: 'https://api.test/users/*/orders?x=(1)' });
    assert.equal(mockMatches(r, 'GET', 'https://api.test/users/42/orders?x=(1)'), true);
    assert.equal(mockMatches(r, 'GET', 'https://api.test/users/42/orders?x=1'), false);
    assert.equal(mockMatches(rule({ url: '*/users' }), 'GET', 'https://api.test/users/1'), false);
  });

  it('takes the url literally with exact', () => {
    const exact = rule({ url: 'https://api.test/users/1?q=*', exact: true });
    assert.equal(mockMatches(exact, 'GET', 'https://api.test/users/1?q=*'), true);
    assert.equal(mockMatches(exact, 'GET', 'https://api.test/users/1?q=x'), false);
    assert.equal(mockMatches(exact, 'GET', 'https://api.test/users/1?q=*&p=2'), false);
    assert.equal(normalizeMockRule({ url: '/x', exact: true }, 'a').exact, true);
  });

  it('normalizes rules and reports the first bad one', () => {
    const r = normalizeMockRule({ url: ' /x ', method: 'post', response: { body: [1] } }, 'm9');
    assert.deepEqual(r, {
      id: 'm9',
      enabled: true,
      method: 'POST',
      url: '/x',
      response: { status: 200, headers: { 'content-type': 'application/json' }, body: '[1]' },
    });
    assert.equal(normalizeMockRule({ url: '/x', method: '*' }, 'a').method, '');
    assert.match(normalizeMockRules([{ url: '/a' }, { url: '' }]), /^rule 2: url is required/);
    assert.deepEqual(
      normalizeMockRules([{ id: 'a', url: '/a' }, { id: 'a', url: '/b' }]).map((x) => x.id),
      ['a', 'a-']
    );
    // A rule added above the others doesn't take the name of one of them.
    assert.deepEqual(
      normalizeMockRules([{ url: '/new' }, { id: 'm1', url: '/a' }, { id: 'm2', url: '/b' }, { url: '/c' }]).map((x) => x.id),
      ['m3', 'm1', 'm2', 'm4']
    );
  });

  it('says what is wrong with a rule, rather than leave it out', () => {
    const wrong = [
      [{ status: 503 }, /^"status" is not a field of a rule: use response\.status$/],
      [{ body: 'x' }, /use response\.body$/],
      [{ delay: 5 }, /use delayMs$/],
      [{ method: ['GET'] }, /^method must be a string$/],
      [{ enabled: 'false' }, /^enabled must be true or false$/],
      [{ exact: 1 }, /^exact must be true or false$/],
      [{ delayMs: 'soon' }, /^delayMs must be a number between 0 and 120000$/],
      [{ response: { statusCode: 500 } }, /^response has no field "statusCode": it takes status, headers, body/],
      [{ response: { headers: { a: { b: 1 } } } }, /^header "a" must be a string$/],
      [{ respons: { status: 500 } }, /^the rule does nothing: .* "respons" is not a field$/],
    ];
    for (const [fields, error] of wrong) assert.match(normalizeMockRule({ url: '/x', ...fields }, 'a'), error);
    const rule = (fields) => normalizeMockRule({ url: '/x', ...fields }, 'a');
    assert.equal(rule({ delayMs: '500' }).delayMs, 500);
    assert.equal(rule({ response: { status: '404' } }).response.status, 404);
    // One without an effect lets some calls through ahead of a rule for all; a note in one harms nobody.
    assert.equal(rule({}).id, 'a');
    assert.equal(rule({ comment: 'x', fail: 'down' }).fail, 'down');
  });

  it('takes several cookies', () => {
    const { response } = normalizeMockRule({ url: '/x', response: { headers: { 'Set-Cookie': ['a=1', 'b=2'], 'x-l': ['1', '2'] } } }, 'a');
    assert.deepEqual(response.headers, { 'set-cookie': ['a=1', 'b=2'], 'x-l': '1, 2' });
  });
});

describe('call trees', () => {
  // ts is an entry's latest event: its end once settled.
  const call = (start, dur) => ({ ts: start + dur, durationMs: dur, state: 'done' });

  it('derives the start time', () => {
    assert.equal(startedAt(call(100, 50)), 100);
    assert.equal(startedAt({ ts: 100, state: 'pending' }), 100);
  });

  it('counts sequential steps', () => {
    assert.equal(callSteps([call(0, 10), call(10, 10), call(21, 5)]), 3);
    assert.equal(callSteps([call(0, 10), call(1, 10), call(2, 10)]), 1);
    assert.equal(callSteps([call(0, 10), call(2, 10), call(30, 1)]), 2);
    // A call that ends a moment after the next one starts still came first.
    assert.equal(callSteps([call(0, 10), call(9, 10)]), 2);
    assert.equal(callSteps([call(0, 75), call(71, 9)]), 2);
    // Seen on loaded machines: three calls in a row, each recorded as ending
    // after the next one started.
    assert.equal(callSteps([call(4, 148), call(144, 27), call(168, 6)]), 3);
    assert.equal(callSteps([call(1, 151), call(145, 31), call(167, 26)]), 3);
    // Overlapping for longer than that is running side by side.
    assert.equal(callSteps([call(20, 1473), call(1309, 563), call(1810, 292)]), 1);
    // Parallel calls start together, however long they take.
    assert.equal(callSteps([call(0, 1000), call(5, 400), call(8, 990)]), 1);
    assert.equal(callSteps([call(0, 75), call(40, 9)]), 1);
    assert.equal(callSteps([{ ts: 0, state: 'pending' }, call(50, 1)]), 1);
  });

  it('takes no notice of what a cache answered: it cost no time, and went out only once', () => {
    const cached = { ...call(10, 1), source: 'cache' };
    assert.equal(callSteps([call(0, 10), cached, call(20, 10)]), 2);
    const keyed = (source) => ({ key: 'GET https://x/', source });
    assert.deepEqual([...duplicateCounts([keyed('fetch'), keyed('cache')])], []);
    assert.deepEqual([...duplicateCounts([keyed('fetch'), keyed('cache'), keyed('http')])], [['GET https://x/', 2]]);
  });

  it('keys calls by method, url and body', () => {
    const a = callKey({ method: 'POST', url: 'https://x/graphql', reqBody: '{"q":1}' });
    const b = callKey({ method: 'POST', url: 'https://x/graphql', reqBody: '{"q":2}' });
    assert.notEqual(a, b);
    assert.equal(a, callKey({ method: 'POST', url: 'https://x/graphql', reqBody: '{"q":1}' }));
    // Of a long body only the first part is kept.
    const cut = (reqBodySize) => callKey({ method: 'POST', url: 'https://x/', reqBody: 'same', reqBodySize });
    assert.notEqual(cut(5000), cut(5001));
  });

  it('keys calls by the headers that say who asks, and by no others', () => {
    const key = (reqHeaders, reqTokens) => callKey({ method: 'GET', url: 'https://x/me', reqHeaders, reqTokens });
    const plain = key({});
    assert.equal(plain, 'GET https://x/me');
    for (const name of ['authorization', 'cookie', 'x-api-key', 'X-Tenant-Id', 'x-tenant', 'x-org-id', 'x-user', 'accept-language']) {
      assert.notEqual(key({ [name]: 'a' }), key({ [name]: 'b' }), name);
      assert.notEqual(key({ [name]: 'a' }), plain, name);
      assert.equal(key({ [name]: 'a', accept: '*/*' }), key({ accept: 'text/html', [name]: 'a' }), name);
    }
    for (const name of ['user-agent', 'accept', 'traceparent', 'x-request-id', 'x-client-version', 'content-length', 'host'])
      assert.equal(key({ [name]: 'a' }), plain, name);
    assert.equal(key({ 'accept-language': '*' }), plain);
  });

  it('tells users apart by the claims of a hidden token, and not two tokens of one user', () => {
    const as = (claims) => callKey({
      method: 'GET', url: 'https://x/me', reqHeaders: { authorization: REDACTED }, reqTokens: [{ header: 'authorization', scheme: 'Bearer', jose: { alg: 'RS256' }, claims }],
    });
    assert.notEqual(as({ sub: 'ada' }), as({ sub: 'bob' }));
    assert.equal(as({ sub: 'ada', aud: 'x', iat: 1, exp: 9, jti: 'a' }), as({ aud: 'x', sub: 'ada', iat: 2, exp: 10, jti: 'b' }));
    assert.equal(hidesAsker({ reqHeaders: { authorization: REDACTED } }), true);
    assert.equal(hidesAsker({ reqHeaders: { authorization: REDACTED }, reqTokens: [{ header: 'authorization', jose: {}, claims: {} }] }), false);
    assert.equal(hidesAsker({ reqHeaders: { accept: 'x' } }), false);
  });
});

describe('lines of code', () => {
  const line = { file: 'lib/User.ts', line: 3, column: 27, name: 'getUser' };

  it('are written the way editors take them', () => {
    assert.equal(codePlace(line), 'lib/User.ts:3');
    assert.equal(codePlace(line, true), 'lib/User.ts:3:27');
    assert.equal(codePlace({ file: 'lib/User.ts' }, true), 'lib/User.ts');
  });

  it('are found by a part of the path, the function, or the line itself', () => {
    for (const text of ['user.ts', 'lib/', 'LIB\\user', 'getuser', 'User.ts:3', 'lib/User.ts:3:27', ':3', 'user.ts:']) {
      assert.ok(madeFrom(line, text), text);
    }
    for (const text of ['user.ts:4', 'user.ts:33', 'getUser:3', 'app/', 'user.tsx']) assert.ok(!madeFrom(line, text), text);
    assert.ok(!madeFrom({ file: 'lib/User.ts' }, 'user.ts:3'), 'the line is not known');
  });

  it('are found by the path an editor copies', () => {
    for (const text of ['/home/me/app/lib/User.ts', '/home/me/app/lib/User.ts:3:27', 'C:\\me\\app\\lib\\User.ts:3', './lib/User.ts:3', './lib']) {
      assert.ok(madeFrom(line, text), text);
    }
    for (const text of ['/home/me/app/lib/User.ts:4', '/home/me/app/mylib/User.ts', './app/lib/User.ts']) assert.ok(!madeFrom(line, text), text);
    assert.ok(madeFrom({ file: '../packages/api/index.ts', line: 1 }, '/repo/packages/api/index.ts:1'), 'above the folder it was started in');
  });

  it('are not taken for those of a file with the same end in the app next to it', () => {
    const found = (file, text, cwd = '/repo/apps/web') => {
      const wanted = seenFrom(cwd, text);
      return madeFrom({ file, line: 3 }, wanted.text, wanted.exact);
    };
    assert.ok(found('lib/api.ts', '/repo/apps/web/lib/api.ts'));
    assert.ok(found('lib/api.ts', '/Repo/apps/web/lib/api.ts:3:27'));
    assert.ok(!found('lib/api.ts', '/repo/apps/admin/lib/api.ts'));
    assert.ok(!found('src/lib/api.ts', '/repo/apps/web/lib/api.ts'));
    assert.ok(!found('lib/api.ts', '/repo/apps/web-2/lib/api.ts'));
    assert.ok(found('../admin/lib/api.ts', '/repo/apps/admin/lib/api.ts:3'));
    assert.ok(found('../../packages/api/index.ts', '/repo/packages/api/index.ts'));
    assert.ok(found('lib/api.ts', 'c:\\repo\\web\\lib\\api.ts:3', 'C:\\repo\\web'));
    assert.ok(!found('lib/api.ts', 'C:\\repo\\admin\\lib\\api.ts', 'C:\\repo\\web'));
    // The editor sees other folders than a container does, and than Linux on Windows.
    assert.ok(found('lib/api.ts', '/home/me/shop/lib/api.ts', '/app'));
    assert.ok(found('lib/api.ts', '\\\\wsl.localhost\\Ubuntu\\repo\\apps\\web\\lib\\api.ts'));
    for (const text of ['api.ts', './lib/api.ts', 'lib/']) assert.ok(found('lib/api.ts', text), text);
    // As in the stack trace of an ES module, and a whole folder.
    assert.ok(found('lib/api.ts', 'file:///repo/apps/web/lib/api.ts:3:27'));
    assert.ok(found('lib/api.ts', 'file:///C:/repo/web/lib/api.ts:3', 'C:\\repo\\web'));
    assert.ok(!found('lib/api.ts', 'file:///repo/apps/admin/lib/api.ts'));
    assert.ok(found('lib/api.ts', '/repo/apps/web/lib/'));
    assert.ok(!found('src/lib/api.ts', '/repo/apps/web/lib/'));
  });
});
