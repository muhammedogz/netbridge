/**
 * The collector on its own, fed over /ingest the way the capture layer does
 * it: its request table, what it makes of lost processes, the queries, the
 * replay options and the mocks file.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { ROOT, sleep, startOrigin, waitFor } from './helpers.mjs';
import { startHttp2Origin } from './http2-origin.mjs';

const require = createRequire(import.meta.url);
const dist = (...file) => require(path.join(ROOT, 'dist', ...file));
const { startCollector } = dist('collector', 'index.js');
const { MockStore } = dist('collector', 'mocks.js');
const { SseHub } = dist('collector', 'sse.js');
const { RequestStore } = dist('collector', 'store.js');

const TOKEN = 'test-token';
const event = (id, phase, over = {}) => ({
  id,
  phase,
  ts: 1000,
  pid: 1,
  source: 'fetch',
  method: 'GET',
  url: `https://api.test/${id}`,
  ...over,
});
const line = (...args) => `${JSON.stringify(event(...args))}\n`;

/** An open POST to /ingest, as each captured process has one. */
function openIngest(port, live = true) {
  const headers = { 'x-netbridge-token': TOKEN, ...(live ? { 'x-netbridge-live': '1' } : {}) };
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/ingest', headers, agent: false });
  req.on('error', () => {});
  return req;
}

const json = (body, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('the request table', () => {
  it('drops calls that are done before one that is still open', () => {
    const store = new RequestStore(undefined, 3);
    store.record(event('stream', 'start'));
    for (const id of ['a', 'b', 'c']) store.record(event(id, 'end'));
    assert.deepEqual(store.values().map((e) => e.id), ['stream', 'b', 'c']);
  });

  it('says of an open request how many of its calls were dropped, to those that load the table later, too', () => {
    const store = new RequestStore(undefined, 2);
    store.record(event('page', 'start', { source: 'inbound' }));
    for (const id of ['a', 'b', 'c']) store.record(event(id, 'end', { parentId: 'page' }));
    store.record(event('page', 'end', { source: 'inbound', status: 500 }));
    assert.equal(store.get('page').callsDropped, 2);
    const { state, ...entry } = store.get('page');
    const later = new RequestStore();
    later.record({ ...entry, phase: 'end' });
    assert.equal(later.get('page').callsDropped, 2);
  });

  it('forgets an open call it dropped for good', () => {
    const store = new RequestStore(undefined, 2);
    for (const id of ['a', 'b', 'c']) store.record(event(id, 'start'));
    assert.deepEqual(store.values().map((e) => e.id), ['b', 'c']);
    // Its later events would make an entry without a request.
    assert.equal(store.record(event('a', 'response', { status: 200 })), false);
    assert.equal(store.record(event('a', 'end', { status: 200 })), false);
    store.clear();
    assert.equal(store.record(event('b', 'end', { status: 200 })), false);
    assert.equal(store.size, 0);
    // The id is free again once its call is over.
    assert.equal(store.record(event('b', 'start')), true);
  });

  it('forgets one that had ended as well: it may have been given up on too early', () => {
    const store = new RequestStore(undefined, 1);
    store.record(event('a', 'error', { error: 'the process ended before a response came' }));
    store.record(event('b', 'end'));
    assert.equal(store.record(event('a', 'end', { status: 200 })), false);
    assert.deepEqual(store.values().map((e) => e.id), ['b']);
  });

  it('keeps the newest entry, however large', () => {
    const store = new RequestStore(1000);
    store.record(event('small', 'end'));
    store.record(event('huge', 'end', { resBody: 'x'.repeat(5000) }));
    assert.deepEqual(store.values().map((e) => e.id), ['huge']);
  });
});

describe('the live feed', () => {
  it('sends the table as it was at one moment, then what changed since', async () => {
    const written = [];
    // A client that takes in a snapshot only when told to.
    const res = Object.assign(new EventEmitter(), {
      writeHead() {},
      write: (bytes) => written.push(bytes) && !String(bytes).startsWith('event: snapshot'),
    });
    const req = new EventEmitter();
    const store = new RequestStore();
    const hub = new SseHub();
    store.record(event('large', 'end', { resBody: 'x'.repeat(1024 * 1024) }));
    store.record(event('open', 'start'));
    hub.subscribe(req, res, store.values(), [{ id: 'm1' }], ['one']);
    // Its first part is on the way when the other entry moves on.
    for (const e of [event('open', 'response', { status: 200 }), event('open', 'end', { status: 200, resBody: 'text' })]) {
      store.record(e);
      hub.event(e);
    }
    for (let i = 0; i < 2; i++) {
      await sleep(5);
      res.emit('drain');
    }
    await waitFor(() => written.length === 6, { label: 'all that was written' });
    req.emit('close');
    // As text it could wait for a 'drain' that never comes, see writeText.
    assert.ok(written.every(Buffer.isBuffer));
    const [mocks, unseen, first, second, ...live] = written.map((text) => [/^event: (.*)$/m.exec(text)?.[1], JSON.parse(/^data: (.*)$/m.exec(text)[1])]);
    assert.deepEqual([mocks, unseen], [['mocks', [{ id: 'm1' }]], ['unseen', ['one']]]);
    assert.deepEqual([first[0], first[1].map((e) => e.id)], ['snapshot', ['large']]);
    assert.deepEqual([second[0], second[1].map((e) => [e.id, e.state, e.status])], ['snapshot', [['open', 'pending', undefined]]]);
    assert.deepEqual(live.map(([name, e]) => [name, e.phase]), [[undefined, 'response'], [undefined, 'end']]);
  });
});

describe('clients whose calls can\'t be seen', () => {
  it('are named once each, whatever becomes of the list', async () => {
    const told = [];
    const collector = await startCollector(0, { token: TOKEN, onUnseen: (client) => told.push(client) });
    const api = `http://127.0.0.1:${collector.port}`;
    const unseen = async () => (await (await fetch(`${api}/api/health`)).json()).unseen;
    const say = (...clients) => fetch(`${api}/ingest`, { method: 'POST', headers: { 'x-netbridge-token': TOKEN }, body: clients.map((client) => `${JSON.stringify({ kind: 'unseen', client })}\n`).join('') });
    try {
      assert.deepEqual(await unseen(), []);
      await say('Reactor Netty', 'Reactor Netty', '', 7, 'x'.repeat(81), 'pycurl');
      await fetch(`${api}/api/clear`, json({}));
      assert.deepEqual(await unseen(), ['Reactor Netty', 'pycurl']);
      assert.deepEqual([told, collector.unseen(), collector.size()], [['Reactor Netty', 'pycurl'], told, 0]);
      await say(...Array.from({ length: 30 }, (_, i) => `client ${i}`));
      assert.equal((await unseen()).length, 20);
    } finally {
      await collector.close();
    }
  });
});

describe('collector', () => {
  let collector;
  let origin;
  let api;
  const get = async (route) => (await fetch(`${api}${route}`)).json();
  const ingest = async (...events) => {
    const res = await fetch(`${api}/ingest`, { method: 'POST', headers: { 'x-netbridge-token': TOKEN }, body: events.join('') });
    assert.equal(res.status, 204);
  };
  before(async () => {
    origin = await startOrigin();
    collector = await startCollector(0, { token: TOKEN, command: 'pnpm dev', cwd: '/work/shop' });
    api = `http://127.0.0.1:${collector.port}`;
  });
  after(async () => {
    await collector?.close();
    await origin?.close();
  });

  /** The same in pieces of that many bytes. */
  const ingestIn = async (size, bytes) => {
    const req = openIngest(collector.port, false);
    const answered = new Promise((resolve) => req.on('response', (res) => resolve(res.statusCode)));
    for (let i = 0; i < bytes.length; i += size) {
      req.write(bytes.subarray(i, i + size));
      if (i % (size * 10) === 0) await sleep(1);
    }
    req.end();
    assert.equal(await answered, 204);
  };

  it('reads one event per line, however the bytes come in', async () => {
    const text = line('ş', 'start') + 'not json\n' + '{"kind":"other"}\n' + line('ş', 'end', { resBody: '日本語 😀' }).trimEnd();
    await ingestIn(7, Buffer.from(text));
    const entry = await get(`/api/requests/${encodeURIComponent('ş')}`);
    assert.equal(entry.state, 'done');
    assert.equal(entry.resBody, '日本語 😀');
  });

  it('takes bodies as they were sent from behind their event, however the bytes come in', async () => {
    const sent = Buffer.from('{"q":"ş"}\n{"id":"no event","phase":"end"}\n');
    const packed = zlib.gzipSync('日本語 😀');
    const note = (bytes, over) => ({ bytes: bytes.length, size: bytes.length, ...over });
    const event = (id) => line(id, 'end', { reqRaw: note(sent), resRaw: note(packed, { encoding: 'gzip', contentType: 'text/plain' }) });
    for (const size of [1, 5, 64, 100_000]) {
      const id = `in-pieces-of-${size}`;
      await ingestIn(size, Buffer.concat([Buffer.from(event(id)), sent, packed, Buffer.from(line(`${id}-next`, 'end', { resBody: 'in the line' }))]));
      const { reqBody, resBody, reqRaw, resRaw } = await get(`/api/requests/${id}`);
      assert.deepEqual([reqBody, resBody, reqRaw, resRaw], [String(sent), '日本語 😀', undefined, undefined], id);
      assert.equal((await get(`/api/requests/${id}-next`)).resBody, 'in the line');
    }
    assert.equal((await get('/api/requests')).filter((e) => e.id === 'no event').length, 0);
  });

  it('has a part of a body until the whole one comes, and the size of one that was left out', async () => {
    const [part, whole] = ['the first', 'the first and the last'];
    const about = async (id) => {
      const { state, reqBody, reqBodyTruncated, resBody, resBodyTruncated, resBodySize } = await get(`/api/requests/${id}`);
      return { state, reqBody, reqBodyTruncated, resBody, resBodyTruncated, resBodySize };
    };
    await ingest(line('in-parts', 'end', { reqRaw: { bytes: part.length, size: part.length, isPart: true } }), part);
    const none = { resBody: undefined, resBodyTruncated: undefined, resBodySize: undefined };
    assert.deepEqual(await about('in-parts'), { state: 'done', reqBody: part, reqBodyTruncated: true, ...none });
    await ingest(line('in-parts', 'start', { reqBodyTruncated: false, reqRaw: { bytes: whole.length, size: whole.length } }), whole);
    assert.deepEqual(await about('in-parts'), { state: 'done', reqBody: whole, reqBodyTruncated: false, ...none });
    await ingest(line('left-out', 'end', { resRaw: { bytes: 0, size: 5000, isLeftOut: true } }));
    assert.deepEqual(await about('left-out'), { ...none, state: 'done', reqBody: undefined, reqBodyTruncated: undefined, resBodyTruncated: true, resBodySize: 5000 });
  });

  it('settles what a process leaves open when it is gone', async () => {
    const req = openIngest(collector.port);
    req.write(line('lost', 'start', { ts: Date.now() - 500 }) + line('half', 'start') + line('half', 'response', { status: 200, ttfbMs: 5 }) + line('over', 'end'));
    await waitFor(async () => (await get('/api/requests/over')).state === 'done');
    assert.equal((await get('/api/requests/lost')).state, 'pending');
    req.destroy();
    const lost = await waitFor(async () => {
      const e = await get('/api/requests/lost');
      return e.state === 'error' && e;
    });
    assert.equal(lost.error, 'the process ended before a response came');
    assert.ok(lost.durationMs >= 500 && lost.durationMs < 60_000, `${lost.durationMs} ms`);
    const half = await get('/api/requests/half');
    assert.deepEqual([half.state, half.status, half.cancelled], ['done', 200, true]);
    // It was the connection that was gone, not the process.
    await ingest(line('half', 'end', { status: 200, resBody: 'the rest' }));
    const whole = await get('/api/requests/half');
    assert.deepEqual([whole.state, whole.cancelled, whole.resBody], ['done', undefined, 'the rest']);
  });

  it('lists a call that is still running, however long ago it began', async () => {
    await ingest(line('old-open', 'start', { ts: 1000 }), line('old-done', 'end', { ts: 1000 }), line('new', 'end', { ts: 5000 }));
    const ids = (await get('/api/requests?since=2000')).map((e) => e.id);
    assert.deepEqual(['old-open', 'old-done', 'new'].map((id) => ids.includes(id)), [true, false, true]);
    await ingest(line('old-open', 'end'));
  });

  it('answers odd paths', async () => {
    const status = (route) =>
      new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: collector.port, path: route, agent: false }, (res) => resolve(res.resume().statusCode));
        req.on('error', reject);
      });
    assert.deepEqual(await Promise.all(['/api/requests/%', '/api/requests/none', '//', '/nothing'].map(status)), [404, 404, 400, 404]);
  });

  it('finds text in urls, headers, bodies and errors with q=', async () => {
    await ingest(
      line('q-url', 'end', { url: 'https://api.test/Needle(1)' }),
      line('q-head', 'end', { resHeaders: { 'x-found': 'a needle(1)' } }),
      line('q-body', 'end', { reqBody: '{"k":"NEEDLE(1)"}' }),
      line('q-error', 'error', { error: 'needle(1) refused' }),
      line('q-binary', 'end', { resBody: 'needle(1)', resBodyEncoding: 'base64' }),
      line('q-none', 'end')
    );
    const found = async (query) => (await get(`/api/requests?${query}`)).map((e) => e.id);
    assert.deepEqual(await found('q=needle(1)'), ['q-url', 'q-head', 'q-body', 'q-error']);
    assert.deepEqual(await found('q=needle(1)&limit=1'), ['q-error'], 'the newest of those found');
    assert.deepEqual(await found('q=[.*'), []);
  });

  it('finds what gRPC calls say with q=, and has their code', async () => {
    // The message is protobuf: { 1: 'Shoe' }
    const answer = { resHeaders: { 'content-type': 'application/grpc' }, resBody: 'AAAAAAYKBFNob2U=', resBodyEncoding: 'base64' };
    await ingest(
      line('rpc-ok', 'end', { ...answer, resTrailers: { 'grpc-status': '0' } }),
      line('rpc-none', 'end', { ...answer, resTrailers: { 'grpc-status': '5', 'grpc-message': 'sold%20out' } })
    );
    const found = async (text) => (await get(`/api/requests?q=${encodeURIComponent(text)}`)).map((e) => e.id);
    assert.deepEqual(await found('"1":"shoe"'), ['rpc-ok', 'rpc-none']);
    for (const text of ['NOT_FOUND', 'sold out', 'grpc-status: 5']) assert.deepEqual(await found(text), ['rpc-none'], text);
    const codes = (await get('/api/requests?summary=1')).filter((e) => e.grpc).map((e) => e.grpc);
    assert.deepEqual(codes, [{ code: 0 }, { code: 5, message: 'sold out' }]);
  });

  it('a summary follows its entry', async () => {
    const summary = async () => (await get('/api/requests?summary=1')).find((e) => e.id === 'late');
    await ingest(line('late', 'error', { error: 'given up' }));
    assert.equal((await summary()).error, 'given up');
    assert.equal((await summary()).resBody, undefined);
    await ingest(line('late', 'end', { status: 201, resBody: 'done after all' }));
    const now = await summary();
    assert.deepEqual([now.state, now.status, now.error, now.resBodySize], ['done', 201, undefined, 14]);
  });

  it('says what it runs, and where', async () => {
    const health = await get('/api/health');
    assert.equal(health.command, 'pnpm dev');
    assert.equal(health.cwd, '/work/shop');
    // For pages on a machine whose clock differs.
    assert.ok(Math.abs(health.now - Date.now()) < 5000, `${health.now}`);
  });

  it('lets local pages and tools frame the UI, and nobody else', async () => {
    const policy = (await fetch(`${api}/`)).headers.get('content-security-policy');
    assert.match(policy, /; frame-ancestors 'self' http:\/\/localhost:\* /);
    assert.doesNotMatch(policy, /https?:\/\/\*|\s\*/);
    // The overlay sits in the app's own pages, whatever their host is.
    assert.doesNotMatch((await fetch(`${api}/overlay.html`)).headers.get('content-security-policy'), /frame-ancestors/);
  });

  describe('resend', () => {
    const resend = async (payload) => {
      const res = await fetch(`${api}/api/resend`, json(payload));
      return { status: res.status, ...(await res.json()) };
    };
    before(() =>
      ingest(
        line('order', 'end', {
          method: 'POST',
          url: `${origin.url}/echo`,
          reqHeaders: { 'content-type': 'text/plain', 'x-trace': 't1', authorization: '«redacted»' },
          reqBody: 'captured',
        }),
        line('page', 'end', { source: 'inbound', method: 'POST', url: `${origin.url}/echo`, reqHeaders: { 'content-length': '9' } })
      )
    );

    it('puts headers on top of the captured ones; null leaves one out', async () => {
      const { reqHeaders } = await resend({ id: 'order', headers: { 'X-Extra': 'yes', 'x-trace': null } });
      assert.deepEqual(reqHeaders, { 'content-type': 'text/plain', 'x-extra': 'yes' });
    });

    it('sends only the headers given with replaceHeaders', async () => {
      const { reqHeaders, resBody } = await resend({ id: 'order', headers: { 'x-only': '1' }, replaceHeaders: true });
      assert.deepEqual(reqHeaders, { 'x-only': '1' });
      assert.equal(JSON.parse(resBody).echoed, 'captured');
    });

    it('asks for the body of an inbound request, which nobody kept', async () => {
      const refused = await resend({ id: 'page' });
      assert.equal(refused.status, 400);
      assert.match(refused.error, /not captured/);
      const sent = await resend({ id: 'page', body: 'by hand' });
      assert.equal(JSON.parse(sent.resBody).echoed, 'by hand');
    });

    describe('over HTTP/2', () => {
      let server;
      const call = (id, route, over) => line(id, 'end', { source: 'http2', url: `${server.url}${route}`, ...over });
      before(async () => {
        server = await startHttp2Origin();
        await ingest(
          call('h2-post', '/echo', { method: 'POST', reqHeaders: { 'content-type': 'text/plain', 'x-id': '7' }, reqBody: 'one two' }),
          call('h2-trailers', '/trailers'),
          call('h2-in', '/json', { source: 'inbound', http2: true }),
          ...['half', 'torn', 'refused', 'gone'].map((id) => call(id, `/${id}`)),
          call('rpc', '/a.B/C', { source: 'grpc', method: 'POST' }),
          call('rpc-in', '/a.B/C', { source: 'inbound', method: 'POST', reqHeaders: { 'content-type': 'application/grpc' } })
        );
      });
      after(() => server?.close());

      it('goes out the way the call did', async () => {
        const sent = await resend({ id: 'h2-post' });
        assert.deepEqual([sent.state, sent.status, sent.resBody], ['done', 201, '["POST","7","one two"]']);
        const again = await resend({ id: sent.id, body: 'three' });
        assert.deepEqual([again.state, again.resBody, again.http2], ['done', '["POST","7","three"]', true]);
        assert.equal((await resend({ id: 'h2-in' })).resBody, '{"from":"origin"}');
        const { resBody, resTrailers } = await resend({ id: 'h2-trailers' });
        assert.deepEqual([resBody, resTrailers], ['with trailers', { 'x-sum': '42' }]);
      });

      it('says how it failed', async () => {
        const replays = [...['half', 'torn', 'refused', 'gone'].map((id) => ({ id })), { id: 'h2-trailers', url: 'http://127.0.0.1:1/' }];
        const failed = await Promise.all(replays.map(resend));
        assert.deepEqual(failed.map(({ state, resHeaders, resBody }) => [state, resHeaders !== undefined, resBody]), [
          ['error', true, 'half'],
          ['error', true, 'torn'],
          ...Array(3).fill(['error', false, undefined]),
        ]);
        const why = [/INTERNAL_ERROR/, /before the response was complete/, /INTERNAL_ERROR/, /before a response came/, /ECONNREFUSED/];
        for (const [i, { error }] of failed.entries()) assert.match(error, why[i]);
      });

      it('leaves no connection open, not even for a header that HTTP/2 refuses', async () => {
        const { state, error } = await resend({ id: 'h2-trailers', headers: { te: 'gzip' } });
        assert.deepEqual([state, /te\b/.test(error)], ['error', true]);
        await sleep(200);
        assert.equal(server.connections(), 0);
      });

      it('leaves gRPC to grpcurl', async () => {
        for (const id of ['rpc', 'rpc-in']) {
          const { status, error } = await resend({ id });
          assert.equal(status, 400);
          assert.match(error, /use grpcurl/);
        }
      });
    });

    describe('on the wire', () => {
      /** Answers with a redirect that tells what came in: method, headers, and the body in hex. */
      let server;
      let url;
      before(async () => {
        server = http.createServer((req, res) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c)).on('end', () => {
            const { host, connection, ...headers } = req.headers;
            res.writeHead(302, { location: '/next' }).end(JSON.stringify([req.method, headers, Buffer.concat(chunks).toString('hex')]));
          });
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        url = `http://127.0.0.1:${server.address().port}/`;
        const text = { method: 'POST', url, reqBody: 'Şükrü', reqHeaders: { 'content-type': 'text/plain; charset=ISO-8859-9' } };
        await ingest(
          line('turkish', 'end', { ...text, reqBodyCharset: 'iso-8859-9' }),
          line('mislabelled', 'end', text),
          line('search', 'end', { ...text, method: 'GET', reqBody: '{"query":{}}' }),
          line('plain', 'end', { url, reqHeaders: { accept: 'text/html', 'user-agent': 'shop/1', 'x-back': '/cb?id_token=«redacted»&n=1' } })
        );
      });
      after(() => server?.close());
      const sent = async (payload) => JSON.parse((await resend(payload)).resBody);
      const ENCODINGS = { 'accept-encoding': 'gzip, deflate, br' };

      it('a redirect stays one', async () => {
        const entry = await resend({ method: 'GET', url });
        assert.deepEqual([entry.state, entry.status], ['done', 302]);
      });

      it('a GET may have a body, but not the one of a POST', async () => {
        const request = async (payload) => {
          const [method, , body] = await sent(payload);
          return [method, Buffer.from(body, 'hex').toString()];
        };
        assert.deepEqual(await request({ id: 'search' }), ['GET', '{"query":{}}']);
        assert.deepEqual(await request({ id: 'plain', body: '{"query":{}}' }), ['GET', '{"query":{}}']);
        assert.deepEqual(await request({ id: 'mislabelled', method: 'GET' }), ['GET', '']);
        assert.deepEqual(await request({ id: 'mislabelled', method: 'GET', body: 'given' }), ['GET', 'given']);
      });

      it('the captured headers go out, without those that hold a redacted value', async () => {
        assert.deepEqual((await sent({ id: 'plain' }))[1], { accept: 'text/html', 'user-agent': 'shop/1', ...ENCODINGS });
      });

      it('the usual headers are filled in, unless they are left out on purpose', async () => {
        assert.deepEqual((await sent({ method: 'GET', url }))[1], { accept: '*/*', 'user-agent': 'node', ...ENCODINGS });
        assert.deepEqual((await sent({ id: 'plain', headers: { accept: null, 'User-Agent': null } }))[1], ENCODINGS);
        assert.deepEqual((await sent({ id: 'plain', replaceHeaders: true }))[1], ENCODINGS);
      });

      it('a body goes out in the bytes it came in', async () => {
        assert.equal((await sent({ id: 'turkish' }))[2], 'de fc 6b 72 fc'.replaceAll(' ', ''));
        // This one said ISO-8859-9, but was UTF-8.
        assert.equal((await sent({ id: 'mislabelled' }))[2], Buffer.from('Şükrü').toString('hex'));
        // What the charset has no bytes for makes it UTF-8, and the header says so.
        const [, headers, body] = await sent({ id: 'turkish', body: '日' });
        assert.deepEqual([headers['content-type'], body], ['text/plain; charset=utf-8', Buffer.from('日').toString('hex')]);
      });

      it('a call over a Unix socket goes to that socket', { skip: process.platform === 'win32' }, async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'netbridge-socket-'));
        const socket = path.join(folder, 'app.sock');
        const local = http.createServer((req, res) => res.end(`${req.headers.host} ${req.url}`));
        await new Promise((r) => local.listen(socket, r));
        const other = { method: 'GET', url: `http://unix:${socket}:/containers/json?all=1` };
        try {
          // Only netbridge's user may open it, but others can reach the port of netbridge.
          const refused = await resend(other);
          assert.deepEqual([refused.status, refused.error], [403, `the app has made no call over the Unix socket ${socket}`]);
          await ingest(line('docker', 'end', { url: `http://unix:${socket}:/info` }));
          assert.equal((await resend({ id: 'docker' })).resBody, 'localhost /info');
          assert.equal((await resend(other)).resBody, 'localhost /containers/json?all=1');
          assert.equal((await resend({ id: 'docker', url: 'http://unix:/run/another.sock:/info' })).status, 403);
        } finally {
          await new Promise((r) => local.close(r));
          fs.rmSync(folder, { recursive: true, force: true });
        }
      });

      it('the scheme may be in capitals', async () => {
        const entry = await resend({ method: 'GET', url: url.replace('http:', 'HTTPS:') });
        assert.equal(entry.state, 'error');
        // It got as far as speaking TLS, to a server that doesn't.
        assert.doesNotMatch(entry.error, /not supported/);
      });

      it('its result comes back even when the table is cleared meanwhile', async () => {
        const replayed = resend({ method: 'GET', url: `${origin.url}/slow-ish` });
        await sleep(20);
        await fetch(`${api}/api/clear`, { method: 'POST' });
        const entry = await replayed;
        assert.deepEqual([entry.state, entry.method, entry.status, entry.resBody], ['done', 'GET', 200, 'ok']);
        assert.deepEqual(await get('/api/requests'), []);
      });
    });
  });

  it('sends the whole list to a client that is slow, whatever letters are in it', async () => {
    // Text that is long in bytes, and half as long in characters.
    const ids = Array.from({ length: 80 }, (_, i) => `slow-${i}`);
    const full = await startCollector(0, { token: TOKEN });
    const base = `http://127.0.0.1:${full.port}`;
    const agent = new http.Agent();
    try {
      const body = ids.map((id) => line(id, 'end', { resBody: 'ü'.repeat(40_000) })).join('');
      await fetch(`${base}/ingest`, { method: 'POST', headers: { 'x-netbridge-token': TOKEN }, body });
      const res = await new Promise((resolve, reject) => http.get(`${base}/api/requests`, { agent }, resolve).on('error', reject));
      await sleep(200);
      let text = '';
      res.setEncoding('utf8').on('data', (piece) => (text += piece));
      await waitFor(() => res.complete, { label: 'the rest of the list' });
      assert.deepEqual(JSON.parse(text).map((entry) => entry.id), ids);
    } finally {
      agent.destroy();
      await full.close();
    }
  });

  it('close() waits for what its processes still have to say', async () => {
    const other = await startCollector(0, { token: TOKEN });
    const req = openIngest(other.port);
    req.write(line('early', 'start'));
    await waitFor(() => other.size() === 1);
    const closed = other.close();
    req.end(line('last', 'end'));
    await closed;
    assert.equal(other.size(), 2);
  });
});

describe('the port of the collector', () => {
  const { listen } = http.Server.prototype;
  after(() => delete http.Server.prototype.listen);

  /** Has the system refuse these ports, the way Windows does with those that it keeps for itself. */
  function refuse(ports) {
    http.Server.prototype.listen = function (port, ...rest) {
      if (!ports.includes(port)) return listen.call(this, port, ...rest);
      const error = Object.assign(new Error(`listen EACCES: permission denied 127.0.0.1:${port}`), { code: 'EACCES' });
      process.nextTick(() => this.emit('error', error));
      return this;
    };
  }

  it('is the next one if the system keeps the first for itself', async () => {
    const free = await startCollector(0, { token: TOKEN });
    free.close();
    refuse([free.port - 2, free.port - 1]);
    const collector = await startCollector(free.port - 2, { token: TOKEN });
    collector.close();
    assert.ok(collector.port >= free.port, `${collector.port}`);
  });

  it('is no other than a low one that was asked for', async () => {
    refuse([80]);
    await assert.rejects(startCollector(80, { token: TOKEN }), { code: 'EACCES' });
  });
});

describe('the --mocks file', () => {
  let dir;
  let file;
  let store;
  const write = (text) => fs.writeFileSync(file, text);
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-mocks-file-'));
    file = path.join(dir, 'mocks.json');
    write('[{"id":"a","url":"/a","response":{"body":{"n":1}}}]');
    store = new MockStore(file);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('gets JSON bodies as JSON, and text that JSON would change as text', () => {
    store.upsert({ id: 'long', url: '/long', response: { headers: { 'content-type': 'application/json' }, body: '{"id":9007199254740993}' } });
    const [a, long] = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(a.response.body, { n: 1 });
    assert.equal(long.response.body, '{"id":9007199254740993}');
    assert.equal(new MockStore(file).get('a').response.body, '{"n":1}');
  });

  it('is read again when someone edits it', async () => {
    const changes = [];
    store.onChange((rules) => changes.push(rules.map((r) => r.id)));
    store.watch();
    write('[{"id":"b","url":"/b","delayMs":5}]');
    await waitFor(() => changes.length > 0, { label: 'the edit' });
    assert.deepEqual(changes, [['b']]);
    assert.equal(store.get('b').delayMs, 5);
  });

  it('keeps an edit that a change made in the UI meets halfway', () => {
    write('[{"id":"b","url":"/b"},{"id":"c","url":"/c"}]');
    store.upsert({ id: 'd', url: '/d' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((r) => r.id), ['b', 'c', 'd']);
  });

  it('is not written over while it is broken', () => {
    write('[{"id":"b",');
    assert.match(store.upsert({ id: 'e', url: '/e' }), /not valid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), '[{"id":"b",');
    assert.deepEqual(store.list().map((r) => r.id), ['b', 'c', 'd']);
  });
});
