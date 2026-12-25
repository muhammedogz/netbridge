/**
 * What the collector makes of the messages of an agent, see docs/agents.md.
 * They come from here, and not from an app in another language.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'crypto';
import http from 'http';
import { createRequire } from 'module';
import net from 'net';
import path from 'path';
import zlib from 'zlib';
import { ROOT, settled, waitFor } from './helpers.mjs';
import { SHOP_FILE, bytes, eight, int } from './protobuf.mjs';

const { startCollector } = createRequire(import.meta.url)(path.join(ROOT, 'dist', 'collector', 'index.js'));

const TOKEN = 'test-token';
const CWD = path.resolve('/work/shop');
const T0 = 1_700_000_000_000;
const base64 = (body) => Buffer.from(body).toString('base64');

describe('an agent', () => {
  let collector;
  let api;
  let last = 0;
  const agents = [];
  before(async () => {
    collector = await startCollector(0, { token: TOKEN, cwd: CWD });
    api = `http://127.0.0.1:${collector.port}`;
  });
  after(async () => {
    for (const { req } of agents) req.destroy();
    await collector?.close();
  });

  /** The connection of an agent, with the lists of rules it was sent. */
  async function connect() {
    const headers = { 'x-netbridge-token': TOKEN, 'x-netbridge-live': '1', 'x-netbridge-agent': 'test' };
    const req = http.request({ host: '127.0.0.1', port: collector.port, method: 'POST', path: '/ingest', headers, agent: false });
    const agent = { req, rules: [] };
    agents.push(agent);
    req.on('error', () => {});
    req.flushHeaders();
    const res = await new Promise((resolve) => req.on('response', resolve));
    assert.equal(res.statusCode, 200);
    let text = '';
    res.setEncoding('utf8').on('error', () => {});
    res.on('data', (chunk) => {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      for (const line of lines) if (line.startsWith('[')) agent.rules.push(JSON.parse(line));
    });
    /** Tell of a call. Each message is `[phase, ms since T0, the rest]`. */
    agent.tell = (messages, id = `call-${++last}`) => {
      for (const [phase, at, more] of messages) req.write(`${JSON.stringify({ id, phase, ts: T0 + at, ...more })}\n`);
      return id;
    };
    return agent;
  }

  /** The entry of a call, once it is as wanted. */
  const entry = (id, wanted = settled) =>
    waitFor(async () => (await (await fetch(`${api}/api/requests`)).json()).find((r) => r.id === id && wanted(r)), { label: id, intervalMs: 10 });
  const ids = async () => (await (await fetch(`${api}/api/requests`)).json()).map((r) => r.id);
  const start = (more) => ({ pid: 7, method: 'get', url: 'http://api.test/items', headers: [], stack: [], ...more });

  it('tells the bare facts, and the collector makes a call of them', async () => {
    const agent = await connect();
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const jwt = `${part({ alg: 'none' })}.${part({ sub: 'user-1' })}.c2ln`;
    const zipped = zlib.gzipSync('{"ok":"yes ✓"}');
    const id = agent.tell([
      ['start', 0, start({ method: 'post', url: 'https://me:secret@api.test/items?q=1', stack: [{ file: path.join(CWD, 'app', 'views.py'), line: 12, name: 'index' }, { file: path.join(CWD, 'app', 'package.dll') }] })],
      ['request', 1, { headers: [['Authorization', `Bearer ${jwt}`], ['Content-Type', 'application/json'], ['X-Twice', 'a'], ['x-twice', 'b']] }],
      ['request', 2, { body: base64('{"name":') }],
      ['request', 3, { body: base64('"ü"}') }],
      ['response', 40, { status: 201, statusText: 'Created', headers: [['Content-Encoding', 'gzip'], ['Content-Type', 'application/json'], ['Set-Cookie', 'sid=1234567890']] }],
      ['body', 50.4, { body: zipped.subarray(0, 9).toString('base64') }],
      ['body', 60, { body: zipped.subarray(9).toString('base64') }],
      ['end', 61.2, {}],
    ]);
    const { reqHeaders, resHeaders, reqTokens, seq, ...call } = await entry(id);
    assert.deepEqual(call, {
      id,
      pid: 7,
      source: 'http',
      method: 'POST',
      url: 'https://api.test/items?q=1',
      state: 'done',
      ts: T0 + 61,
      durationMs: 61,
      ttfbMs: 40,
      status: 201,
      statusText: 'Created',
      stack: [{ file: 'app/views.py', line: 12, name: 'index' }, { file: 'app/package.dll' }],
      reqBody: '{"name":"ü"}',
      reqBodyEncoding: 'utf8',
      resBody: '{"ok":"yes ✓"}',
      resBodyEncoding: 'utf8',
      resChunks: [[50, 9], [60, zipped.length - 9]],
    });
    assert.deepEqual([reqHeaders['x-twice'], reqHeaders['content-type']], ['a, b', 'application/json']);
    assert.ok(!JSON.stringify([reqHeaders, resHeaders]).includes(jwt) && !JSON.stringify(resHeaders).includes('1234567890'));
    assert.equal(reqTokens[0].claims.sub, 'user-1');
  });

  it('says how a call ended', async () => {
    const agent = await connect();
    const response = ['response', 5, { status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] }];
    const failed = agent.tell([['start', 0, start()], ['error', 9, { error: 'ConnectionRefusedError: http://me:secret@api.test is not there' }]]);
    const cancelled = agent.tell([['start', 0, start()], response, ['body', 6, { body: base64('par') }], ['end', 7, { cancelled: true }]]);
    const cut = agent.tell([['start', 0, start()], response, ['body', 6, { body: base64('par') }], ['error', 7, { error: 'closed' }]]);
    const short = agent.tell([['start', 0, start()], ['end', 7, { ...response[2], body: base64('at once') }]]);
    const pick = async (id) => (({ state, status, error, cancelled, resBody, durationMs }) => [state, status, error, cancelled, resBody, durationMs])(await entry(id));
    assert.deepEqual(await pick(failed), ['error', undefined, 'ConnectionRefusedError: http://api.test is not there', undefined, undefined, 9]);
    assert.deepEqual(await pick(cancelled), ['done', 200, undefined, true, 'par', 7]);
    assert.deepEqual(await pick(cut), ['error', 200, 'closed', undefined, 'par', 7]);
    assert.deepEqual(await pick(short), ['done', 200, undefined, undefined, 'at once', 7]);
  });

  it('may leave out a part of a body, or hand it over decoded', async () => {
    const agent = await connect();
    const headers = [['content-type', 'text/plain'], ['content-encoding', 'br']];
    const id = agent.tell([
      ['start', 0, start({ body: base64('beg'), size: 1000 })],
      ['response', 5, { status: 200, headers, decoded: true }],
      ['body', 6, { body: base64('plain '), size: 6 }],
      ['body', 7, { body: base64('text'), size: 500 }],
      ['body', 8, { size: 2000 }],
      ['end', 9, {}],
    ]);
    const call = await entry(id);
    assert.deepEqual([call.reqBody, call.reqBodyTruncated, call.reqBodySize], ['beg', true, 1000]);
    assert.deepEqual([call.resBody, call.resBodyTruncated, call.resBodySize], ['plain text', true, 2506]);
  });

  it('has its calls shown while they go on', async () => {
    const agent = await connect();
    const id = agent.tell([['start', 0, start()]]);
    assert.equal((await entry(id, () => true)).status, undefined);
    agent.tell([['response', 5, { status: 200, headers: [['content-type', 'text/event-stream']] }]], id);
    await entry(id, (r) => r.status === 200);
    agent.tell([['body', 6, { body: base64('data: 1\n\n') }], ['body', 7, { body: base64('data: 2\n\n') }]], id);
    const open = await entry(id, (r) => r.resBody !== undefined);
    assert.deepEqual([open.state, open.resBody, open.ts], ['pending', 'data: 1\n\ndata: 2\n\n', T0]);
  });

  it('tells of every request that its app gets, and the ones that make calls are shown', async () => {
    const agent = await connect();
    const inbound = (at) => agent.tell([['start', at, start({ source: 'inbound', url: 'http://localhost:8000/page' })]]);
    const call = (at, parentId) => agent.tell([['start', at, start({ parentId })], ['end', at + 1, { status: 200 }]]);
    const answered = (id, at) => agent.tell([['response', at, { status: 200 }], ['end', at, {}]], id);
    const [quiet, busy] = [inbound(0), inbound(0)];
    const first = call(10, busy);
    answered(quiet, 20);
    answered(busy, 20);
    // Work goes on after the response, but not for long after the last of it.
    const [soon, later, muchLater] = [call(1500, busy), call(3000, busy), call(9000, busy)];
    const parents = [];
    for (const id of [first, soon, later, muchLater]) parents.push((await entry(id)).parentId);
    assert.deepEqual(parents, [busy, busy, busy, undefined]);
    assert.deepEqual([(await entry(busy)).source, (await entry(busy)).durationMs], ['inbound', 20]);
    assert.ok(!(await ids()).includes(quiet));
    // One that is over and forgotten is nobody's parent.
    inbound(20_000);
    assert.equal((await entry(call(20_001, busy))).parentId, undefined);
  });

  describe('of a language with gRPC', () => {
    const [REQUEST, PRODUCT] = ['shop.v1.ProductRequest', 'shop.v1.Product'];
    const [seven, eightOf] = ['7', '8'].map((id) => base64(bytes(1, id)));
    const rpc = (more) => start({ source: 'grpc', method: 'POST', url: 'http://shop.test:50051/shop.v1.Shop/GetProduct', headers: [['content-type', 'application/grpc']], ...more });
    const withTypes = async () => {
      const agent = await connect();
      agent.req.write(`${JSON.stringify({ kind: 'types', files: [base64(SHOP_FILE)] })}\n`);
      return agent;
    };

    it('sends the messages as they are on the wire, and the .proto files that have the names of their fields', async () => {
      const agent = await withTypes();
      const shoe = base64(Buffer.concat([bytes(1, '7'), bytes(3, int(1, 2n ** 53n + 1n)), int(5, 1), eight(6, 'writeDoubleLE', 0.5)]));
      const id = agent.tell([
        ['start', 0, rpc()],
        ['request', 1, { body: seven, type: REQUEST }],
        ['response', 5, { status: 200, headers: [['x-server', 'one']] }],
        ['body', 6, { body: shoe, type: PRODUCT }],
        ['end', 7, { grpc: { code: 0 }, trailers: [['x-took', '3ms'], ['x-api-key', 'secret-1234567890']] }],
      ]);
      const { seq, resTrailers, ...call } = await entry(id);
      assert.deepEqual(call, {
        id,
        pid: 7,
        source: 'grpc',
        method: 'POST',
        url: 'http://shop.test:50051/shop.v1.Shop/GetProduct',
        state: 'done',
        ts: T0 + 7,
        durationMs: 7,
        ttfbMs: 5,
        status: 200,
        grpc: { code: 0 },
        stack: [],
        reqHeaders: { 'content-type': 'application/grpc' },
        reqBody: '{"id":"7"}',
        reqBodyEncoding: 'utf8',
        resHeaders: { 'x-server': 'one' },
        resBody: '{"id":"7","price":{"cents":"9007199254740993"},"kind":"SHOE","weight":0.5}',
        resBodyEncoding: 'utf8',
      });
      assert.equal(resTrailers['x-took'], '3ms');
      assert.ok(!resTrailers['x-api-key'].includes('1234567890'));
    });

    it('has a list where there is a stream, and an empty message is one too', async () => {
      const agent = await withTypes();
      const wanted = [['request', 1, { body: seven, type: REQUEST }], ['request', 2, { body: '', type: REQUEST }], ['request', 3, { body: eightOf, type: REQUEST }]];
      const answered = [['response', 4, { status: 200, headers: [] }], ['body', 5, { body: '', type: PRODUCT }]];
      const bodies = async (more, messages) => (({ reqBody, resBody }) => [reqBody, resBody])(await entry(agent.tell([['start', 0, rpc(more)], ...messages, ['end', 9, { grpc: { code: 0 } }]])));
      assert.deepEqual(await bodies({ requestStream: true, responseStream: false }, [...wanted, ...answered]), ['[{"id":"7"},{},{"id":"8"}]', '{}']);
      assert.deepEqual(await bodies({ responseStream: true }, [wanted[1], ...answered]), ['{}', '[{}]']);
      assert.deepEqual(await bodies({ requestStream: true, responseStream: true }, [answered[0]]), [undefined, undefined]);
      // It can be seen while it goes on.
      const open = agent.tell([['start', 0, rpc({ responseStream: true })], ...answered]);
      assert.equal((await entry(open, (r) => r.resBody)).state, 'pending');
    });

    it('may not know a type, and may leave out the end of a message', async () => {
      const agent = await withTypes();
      const long = bytes(1, 'a long name');
      const id = agent.tell([
        ['start', 0, rpc()],
        ['request', 1, { body: seven, type: 'shop.v2.Unheard' }],
        ['response', 2, { status: 200, headers: [] }],
        ['body', 3, { body: base64(long.subarray(0, 8)), size: long.length, type: PRODUCT }],
        ['end', 4, { grpc: { code: 0 } }],
      ]);
      const call = await entry(id);
      assert.deepEqual([call.reqBody, call.reqBodyTruncated], ['{"1":"7"}', undefined]);
      assert.deepEqual([call.resBody, call.resBodyTruncated], ['{"id":"a long"}', true]);
      // What goes over gRPC need not be protobuf.
      const other = agent.tell([['start', 0, rpc({ requestStream: true })], ['request', 1, { body: base64('{"json":true}') }], ['request', 2, { body: base64('text') }], ['end', 3, { grpc: { code: 0 } }]]);
      assert.equal((await entry(other)).reqBody, '[{"json":true},"text"]');
      agent.req.write('{"kind":"types"}\n{"kind":"types","files":"none"}\n{"kind":"types","files":[5]}\n{"kind":"types","files":["%%%",""]}\n');
      assert.equal((await entry(agent.tell([['start', 0, rpc()], ['request', 1, { body: seven, type: REQUEST }], ['end', 2, {}]]))).reqBody, '{"id":"7"}');
    });

    it('tells how a call ended, and whether there was an answer', async () => {
      const agent = await connect();
      const pick = async (end) => (({ state, status, grpc, error, cancelled }) => [state, status, grpc, error, cancelled])(await entry(agent.tell([['start', 0, rpc()], end])));
      const missing = { code: 5, message: 'no such product: ü' };
      assert.deepEqual(await pick(['end', 5, { grpc: missing }]), ['done', 200, missing, undefined, undefined]);
      assert.deepEqual(await pick(['end', 5, { grpc: { code: 1 }, cancelled: true }]), ['done', 200, { code: 1 }, undefined, true]);
      const gone = { code: 14, message: 'nobody is there' };
      assert.deepEqual(await pick(['error', 5, { grpc: gone, error: gone.message }]), ['error', undefined, gone, gone.message, undefined]);
    });
  });

  it('tells which calls and requests went over HTTP/2', async () => {
    const agent = await connect();
    const request = agent.tell([['start', 0, start({ source: 'inbound', url: 'https://localhost:8000/', http2: true })]]);
    const calls = [true, false].map((http2) => agent.tell([['start', 1, start({ parentId: request })], ['response', 2, { status: 200, headers: [], http2 }], ['end', 3, {}]]));
    agent.tell([['end', 4, { status: 200 }]], request);
    const seen = [];
    for (const id of [request, ...calls]) seen.push((await entry(id)).http2);
    assert.deepEqual(seen, [true, true, undefined]);
  });

  it('gets the mock rules, and gets them again when they change', async () => {
    const agent = await connect();
    await waitFor(() => agent.rules.length === 1, { label: 'the first list' });
    const rule = { url: '*/items*', response: { status: 503, headers: { 'x-a': 'b' }, body: 'a long one' } };
    const res = await fetch(`${api}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rule) });
    assert.ok(res.ok, await res.text());
    await waitFor(() => agent.rules.length === 2, { label: 'the list with the rule' });
    // The headers and the body are for the collector to send.
    assert.deepEqual([agent.rules[0], agent.rules[1].map((r) => [r.url, r.response])], [[], [['*/items*', { status: 503 }]]]);
    const [{ id: mocked }] = agent.rules[1];
    const call = await entry(agent.tell([['start', 0, start({ mocked, mockAction: 'response' })], ['end', 1, { status: 503 }]]));
    assert.deepEqual([call.mocked, call.mockAction], [mocked, 'response']);
  });

  it('may have the token in the URL of a mocked call, along with the headers of the backend', async () => {
    const mock = { id: 'by-url', url: '*/by-url', response: { status: 418, headers: { 'x-a': 'b' }, body: 'short and stout' } };
    const saved = await fetch(`${api}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mock) });
    assert.ok(saved.ok, await saved.text());
    const ask = (target, headers, method = 'POST') =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: collector.port, method, path: target, headers, agent: false }, async (res) => {
          let text = '';
          for await (const chunk of res) text += chunk;
          resolve([res.statusCode, text]);
        });
        req.on('error', reject).end('sent');
      });
    const foreign = { host: 'api.test', origin: 'https://app.test' };
    assert.deepEqual(await ask(`/__mock/by-url?token=${TOKEN}`, foreign), [418, 'short and stout']);
    for (const target of ['/__mock/by-url', '/__mock/by-url?token=guess', '/__mock/by-url?token=']) assert.equal((await ask(target, foreign))[0], 403, target);
    assert.equal((await ask('/__mock/by-url?token=guess', {}))[0], 401);
    // A key is for one rule, and can be in a header for the URL of the backend.
    const keyOf = (id) => createHmac('sha256', TOKEN).update(id).digest('hex');
    assert.deepEqual(await ask(`/__mock/by-url?key=${keyOf('by-url')}`, foreign), [418, 'short and stout']);
    assert.equal((await ask(`/__mock/by-url?key=${keyOf('other')}`, foreign))[0], 403);
    for (const target of ['/items', 'http://api.test/items']) {
      assert.deepEqual(await ask(target, { ...foreign, 'x-netbridge-mock': `by%2Durl.${keyOf('by-url')}` }), [418, 'short and stout']);
      for (const header of ['', 'by-url', 'by-url.', `by-url.${keyOf('other')}`, `%.${keyOf('%')}`]) assert.equal((await ask(target, { ...foreign, 'x-netbridge-mock': header }))[0], 403, header);
    }
    // It opens nothing else, whatever the path looks like.
    for (const target of ['/api/requests', '/api/mocks', '/__mock/../api/requests', '/ingest']) {
      const [status] = await ask(`${target}?token=${TOKEN}`, foreign, 'GET');
      assert.ok(status === 403 || status === 404, `${target}: ${status}`);
    }
  });

  it('may send what makes no sense', async () => {
    const agent = await connect();
    agent.req.write('not json\n[1]\nnull\n"text"\n{"kind":"other"}\n{"id":"no-time","phase":"start"}\n');
    agent.tell([['end', 1, { status: 200 }]], 'never-started');
    agent.tell([['response', 1, { status: 200 }]], 'never-started');
    const odd = agent.tell([['start', 0, {}], ['nonsense', 1, {}], ['body', 2, { body: '%%%' }], ['end', 3, { error: null }], ['end', 4, {}]]);
    const call = await entry(odd);
    assert.deepEqual([call.method, call.url, call.durationMs, call.error], ['GET', '', 3, undefined]);
    const all = await ids();
    assert.ok(!all.includes('no-time') && !all.includes('never-started'));
  });

  it('may have a field of the wrong type, and only that message is lost', async () => {
    const agent = await connect();
    const fields = { ts: 0, pid: 1, size: 1, status: 200, id: 'a', phase: 'start', method: 'GET', url: '/', body: '', source: 'http', parentId: 'a', mocked: 'a', mockAction: 'fail', statusText: 'OK', error: 'no', decoded: true, cancelled: true, headers: [], stack: [], type: 'a.B', http2: true, requestStream: true, responseStream: true, grpc: { code: 0 }, trailers: [] };
    const values = [5, 'text', true, {}, [], [null], [5], [[]], [['a']], [['a', 5]], [{}], [{ file: 5, line: 1 }], [{ file: 'a.py', line: 'x' }], [{ file: 'a.py', line: 1, name: 5 }], { code: 'x' }, { code: 1.5 }, { code: 1, message: 5 }];
    const lost = [];
    for (const [field, right] of Object.entries(fields)) {
      for (const value of values) {
        if (JSON.stringify(value) === '[]' && Array.isArray(right)) continue;
        if (typeof value === typeof right && typeof right !== 'object') continue;
        lost.push(agent.tell([['start', 0, start({ [field]: value })]]));
      }
    }
    const id = agent.tell([['start', 0, start()], ['response', 1, { status: '200' }], ['end', 2, { status: 200, headers: 'none' }], ['end', 3, { status: 204 }]]);
    const call = await entry(id);
    assert.deepEqual([call.status, call.durationMs], [204, 3]);
    const all = await ids();
    assert.deepEqual(lost.filter((one) => all.includes(one)), []);
    assert.ok(lost.length > 200);
  });

  it('knows that nothing was lost when the collector closes the connection', async () => {
    const line = JSON.stringify({ id: 'the-last', phase: 'start', ts: T0, ...start() });
    const socket = net.connect(collector.port, '127.0.0.1');
    agents.push({ req: socket });
    let answer = '';
    socket.setEncoding('utf8').on('data', (text) => (answer += text));
    const head = ['POST /ingest HTTP/1.1', 'host: 127.0.0.1', `x-netbridge-token: ${TOKEN}`, 'x-netbridge-live: 1', 'x-netbridge-agent: test', 'transfer-encoding: chunked', 'connection: close'];
    socket.write(`${head.join('\r\n')}\r\n\r\n`);
    await waitFor(() => answer.includes(']\n'), { label: 'the rules' });
    const closed = new Promise((resolve) => socket.on('close', resolve));
    socket.write(`${(line.length + 1).toString(16)}\r\n${line}\n\r\n0\r\n\r\n`);
    await closed;
    assert.ok((await ids()).includes('the-last'));
  });

  it('is gone when its connection closes, and its open calls are over', async () => {
    const agent = await connect();
    const asked = agent.tell([['start', 0, start()]]);
    const answered = agent.tell([['start', 0, start()], ['response', 5, { status: 200, headers: [] }], ['body', 6, { body: base64('so far') }]]);
    await entry(answered, (r) => r.status === 200);
    agent.req.destroy();
    assert.equal((await entry(asked)).error, 'the process ended before a response came');
    const { state, cancelled, resBody } = await entry(answered);
    assert.deepEqual([state, cancelled, resBody], ['done', true, 'so far']);
  });
});
