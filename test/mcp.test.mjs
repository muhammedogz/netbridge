/**
 * `netbridge mcp`: JSON-RPC over stdio. Drives the real server against a
 * running collector: handshake, tool list, and each tool's output.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { CLI, FIXTURES, end, runCli, settled, sleep, startMcp, startOrigin, waitFor } from './helpers.mjs';

const { startCollector } = createRequire(import.meta.url)('../dist/collector/index.js');

let origin;
let nb;
let app;
let mcp;
// GET /mocked requests the app served: each is recorded with its two calls.
let mockedServed = 0;

before(async () => {
  origin = await startOrigin();
  nb = await runCli({ command: [process.execPath, path.join(FIXTURES, 'app.mjs')], env: { TARGET_ORIGIN: origin.url } });
  const health = await waitFor(
    async () => {
      const h = await (await fetch(`${nb.base}/api/health`)).json();
      return h.ports?.length ? h : null;
    },
    { label: 'app port' }
  );
  app = `http://127.0.0.1:${health.ports[0]}`;
  await fetch(`${app}/page`);
  await nb.waitForRequests((l) => l.filter((e) => e.parentId && e.state === 'done').length === 3, 'page calls');
  mcp = startMcp({ NETBRIDGE_PORT: String(nb.port) });
});

after(async () => {
  await mcp?.stop();
  await nb?.stop();
  await origin?.close();
});

describe('netbridge mcp', () => {
  it('completes the handshake', async () => {
    const msg = await mcp.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    assert.equal(msg.result.protocolVersion, '2025-06-18');
    assert.equal(msg.result.serverInfo.name, 'netbridge');
    assert.ok(msg.result.capabilities.tools);
    mcp.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  });

  it('offers its newest handshake version to a client asking for one it does not know', async () => {
    const msg = await mcp.request('initialize', { protocolVersion: '2099-01-01', capabilities: {} });
    assert.equal(msg.result.protocolVersion, '2025-11-25');
  });

  it('serves clients that send no handshake (2026-07-28)', async () => {
    const meta = (version) => ({
      _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
    });
    const found = await mcp.request('server/discover', meta('2026-07-28'));
    assert.equal(found.result.resultType, 'complete');
    assert.ok(found.result.supportedVersions.includes('2026-07-28'));
    assert.deepEqual(found.result.capabilities, { tools: {} });
    assert.equal(found.result._meta['io.modelcontextprotocol/serverInfo'].name, 'netbridge');

    const list = await mcp.request('tools/list', meta('2026-07-28'));
    assert.equal(list.result.resultType, 'complete');
    assert.ok(list.result.ttlMs >= 0 && list.result.cacheScope);
    const call = await mcp.request('tools/call', { name: 'list_mocks', arguments: {}, ...meta('2026-07-28') });
    assert.equal(call.result.resultType, 'complete');
    assert.equal(call.result.content[0].text, 'no mock rules');

    const refused = await mcp.request('tools/list', meta('1900-01-01'));
    assert.equal(refused.error.code, -32022);
    assert.equal(refused.error.data.requested, '1900-01-01');
    assert.ok(refused.error.data.supported.includes('2026-07-28'));
    const incomplete = await mcp.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
    assert.equal(incomplete.error.code, -32602);

    // A client of the older versions gets their form.
    assert.equal((await mcp.request('tools/list', {})).result.resultType, undefined);
  });

  it('answers a batch as one', async () => {
    const before = mcp.received.length;
    const ask = (id, method) => ({ jsonrpc: '2.0', id, method });
    mcp.child.stdin.write(`${JSON.stringify([ask('b1', 'ping'), { jsonrpc: '2.0', method: 'notifications/x' }, ask('b2', 'nope')])}\n`);
    const batch = await waitFor(() => mcp.received.slice(before).find(Array.isArray), { label: 'a batch reply' });
    assert.deepEqual(batch.map((m) => [m.id, m.error?.code]), [['b1', undefined], ['b2', -32601]]);
  });

  it('keeps quiet about a call the client took back', async () => {
    const id = 'gone';
    const call = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'list_requests' } };
    const takenBack = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } };
    // In one piece. With two of them the answer can be there before the second one is.
    mcp.child.stdin.write(`${JSON.stringify(call)}\n${JSON.stringify(takenBack)}\n`);
    await mcp.tool('list_requests');
    assert.equal(mcp.received.some((m) => m.id === id), false);
  });

  it('lists its tools', async () => {
    const msg = await mcp.request('tools/list', {});
    const hints = Object.fromEntries(msg.result.tools.map((t) => [t.name, t.annotations]));
    assert.equal(hints.get_request.readOnlyHint, true);
    assert.equal(hints.resend_request.readOnlyHint, false);
    const names = msg.result.tools.map((t) => t.name);
    for (const name of ['list_requests', 'list_hosts', 'get_request', 'get_call_tree', 'resend_request', 'set_mock', 'list_mocks', 'delete_mock', 'clear_requests']) {
      assert.ok(names.includes(name), name);
    }
    for (const t of msg.result.tools) assert.equal(t.inputSchema.type, 'object');
  });

  it('lists requests with filters', async () => {
    const all = await mcp.tool('list_requests');
    assert.equal(all.isError, false);
    assert.match(all.text, /GET http:\/\/127\.0\.0\.1:\d+\/page {2}200/);
    const inbound = await mcp.tool('list_requests', { source: 'inbound' });
    assert.equal(inbound.text.trim().split('\n').length, 1);
    const none = await mcp.tool('list_requests', { status: '5xx' });
    assert.equal(none.text, 'no matching requests');
    const some = await mcp.tool('list_requests', { status: '2xx, error' });
    assert.equal(some.text, all.text);
    const odd = await mcp.tool('list_requests', { status: 'failed' });
    assert.equal(odd.isError, true);
    assert.match(odd.text, /unknown status "failed": use /);
    // In a response body.
    const found = await mcp.tool('list_requests', { search: '"ROUTE":"json"' });
    assert.ok(found.text.includes(`${origin.url}/json`));
    assert.equal((await mcp.tool('list_requests', { search: 'nowhere to be found' })).text, 'no matching requests');
    assert.notEqual((await mcp.tool('list_requests', { sinceSeconds: 600 })).text, 'no matching requests');
  });

  it('takes a message with a line separator in it, which JSON allows', async () => {
    assert.equal((await mcp.tool('list_requests', { search: 'a\u2028b' })).text, 'no matching requests');
  });

  it('shows the call tree of the latest inbound request', async () => {
    const { text } = await mcp.tool('get_call_tree');
    assert.match(text, /3 outbound calls, 3 sequential step\(s\), 2 calls repeat 1 distinct request\(s\)/);
    assert.equal((text.match(/DUPLICATE x2/g) || []).length, 2);
  });

  it('sums up calls per host', async () => {
    const { text } = await mcp.tool('list_hosts');
    // /page made three calls to the origin; the inbound request itself isn't one.
    assert.match(text, /^127\.0\.0\.1:\d+ {2}3 calls {2}p50 \d+ms, p95 \d+ms, max \d+ms {2}\d+ B received$/m);
  });

  it('shows one request with headers and bodies', async () => {
    const list = await nb.requests();
    const call = list.find((e) => e.source === 'fetch');
    const { text } = await mcp.tool('get_request', { id: call.id });
    assert.match(text, /## response body\n\{\n {2}"route": "json"/);
    assert.match(text, /made while handling inbound request/);
    assert.match(text, /started: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/);
    const missing = await mcp.tool('get_request', { id: 'nope' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /404/);
    const inbound = await mcp.tool('get_request', { id: list.find((e) => e.source === 'inbound').id });
    assert.match(inbound.text, /not captured: netbridge keeps no bodies of inbound requests/);
    const unnamed = await mcp.tool('get_request');
    assert.equal(unnamed.isError, true);
    assert.match(unnamed.text, /missing argument: id/);
  });

  it('resends a request', async () => {
    const call = (await nb.requests()).find((e) => e.source === 'fetch');
    const { text } = await mcp.tool('resend_request', { id: call.id });
    assert.match(text, /source: replay/);
    assert.match(text, new RegExp(`replay of ${call.id}`));
  });

  it('manages mock rules', async () => {
    const saved = await mcp.tool('set_mock', { url: '/mock-me', response: { status: 418, body: { tea: true } } });
    assert.match(saved.text, /"id": "m1"/);
    const body = await waitFor(
      async () => {
        const b = JSON.parse(await (await fetch(`${app}/mocked`)).text());
        mockedServed++;
        return b.fetch.status === 418 ? b : null;
      },
      { label: 'mock applied' }
    );
    assert.equal(body.fetch.body, '{"tea":true}');
    assert.match((await mcp.tool('list_mocks')).text, /"status": 418/);
    assert.match((await mcp.tool('delete_mock', { id: 'm1' })).text, /deleted m1/);
    assert.equal((await mcp.tool('list_mocks')).text, 'no mock rules');
    const bad = await mcp.tool('set_mock', { url: '' });
    assert.equal(bad.isError, true);
  });

  it('clears the buffer', async () => {
    // Events still on their way would land after the clear: wait for every
    // /mocked request served above to arrive, and for everything to settle.
    await nb.waitForRequests(
      (l) => l.filter((e) => e.source === 'inbound' && e.url.endsWith('/mocked')).length === mockedServed && l.every(settled),
      'all requests recorded and settled'
    );
    assert.match((await mcp.tool('clear_requests')).text, /cleared/);
    assert.equal((await nb.requests()).length, 0);
  });

  it('says whose calls are missing from its lists', async () => {
    const collector = await startCollector(0, { token: 'token' });
    try {
      const body = ['pycurl', 'curl_cffi'].map((client) => `${JSON.stringify({ kind: 'unseen', client })}\n`).join('');
      await fetch(`http://127.0.0.1:${collector.port}/ingest`, { method: 'POST', headers: { 'x-netbridge-token': 'token' }, body });
      for (const tool of ['list_requests', 'list_hosts']) {
        assert.match((await mcp.tool(tool, { port: collector.port })).text, /^\(the app also makes calls with pycurl and curl_cffi\. netbridge can't see those.*\)\nno /);
      }
      assert.doesNotMatch((await mcp.tool('list_requests')).text, /can't see/);
    } finally {
      await collector.close();
    }
  });

  it('reports a missing collector as a tool error', async () => {
    const { text, isError } = await mcp.tool('list_requests', { port: 1 });
    assert.equal(isError, true);
    assert.match(text, /no netbridge collector answers on port 1/);
  });

  it("says so when the pinned collector isn't there, rather than read another one", async () => {
    const lost = startMcp({ NETBRIDGE_PORT: '1' });
    try {
      const { text, isError } = await lost.tool('list_requests');
      assert.equal(isError, true);
      assert.match(text, /no netbridge collector answers on port 1 \(from NETBRIDGE_PORT\)/);
    } finally {
      await lost.stop();
    }
  });

  it('answers unknown methods with a JSON-RPC error', async () => {
    const msg = await mcp.request('resources/list', {});
    assert.equal(msg.error.code, -32601);
  });
});

describe('netbridge mcp: what a request shows', () => {
  let server;
  let run;
  let agent;
  const text = async (match, args = {}) => {
    const entry = (await run.requests()).find((e) => e.url.endsWith(match));
    return (await agent.tool('get_request', { id: entry.id, ...args })).text;
  };

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/moved') return res.writeHead(302, { location: '/exact' }).end();
      if (req.url === '/binary') return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.alloc(3000, 0x89));
      if (req.url === '/large') return res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(5000));
      if (req.url === '/emoji') return res.writeHead(200, { 'content-type': 'text/plain' }).end('😀'.repeat(500));
      if (req.url === '/open') return void res.writeHead(200, { 'content-type': 'text/plain' }).write('so far');
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":9007199254740993,"price":10.00}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const script = `
      const get = async (path) => (await fetch('${url}' + path)).arrayBuffer();
      get('/exact').then(() => get('/moved')).then(() => get('/binary')).then(() => get('/large')).then(() => get('/emoji')).then(() => get('/open'));
    `;
    run = await runCli({ command: [process.execPath, '-e', script], env: { NETBRIDGE_BODY_LIMIT: '4000' } });
    await run.waitForRequests((l) => l.some((e) => e.url.endsWith('/open') && e.status === 200), 'the open call');
    agent = startMcp({ NETBRIDGE_PORT: String(run.port) });
  });

  after(async () => {
    await agent?.stop();
    await run?.stop();
    server?.closeAllConnections();
    server?.close();
  });

  it('JSON as it was sent: long ids and trailing zeros intact', async () => {
    assert.match(await text('/exact'), /\{\n {2}"id": 9007199254740993,\n {2}"price": 10\.00\n\}/);
  });

  it('the redirects a call followed', async () => {
    assert.match(await text('/moved'), /redirects: GET \S+\/moved 302 -> GET \S+\/exact 200/);
  });

  it('little of a binary body, unless asked for more', async () => {
    const short = await text('/binary');
    assert.match(short, /\(binary, 3000 bytes, in base64\)/);
    assert.ok(short.length < 2000);
    assert.ok((await text('/binary', { maxBodyChars: 10_000 })).length > 4000);
  });

  it('how much of a truncated body is missing', async () => {
    assert.match(await text('/large'), /truncated at capture: the first 4000 bytes of 5000/);
  });

  it('whole characters when it shortens a text', async () => {
    const short = await text('/emoji', { maxBodyChars: 201 });
    assert.match(short, /\n(?:😀){100}\n… \(800 more chars; raise maxBodyChars\)/);
  });

  it('a call that is still running among the recent ones', async () => {
    await sleep(100);
    const recent = (await agent.tool('list_requests', { sinceSeconds: 0.05 })).text;
    assert.match(recent, /\/open/);
    assert.doesNotMatch(recent, /\/exact/);
  });

  it('the status of an answer that is still coming in', async () => {
    const open = await text('/open');
    assert.match(open, /status: 200 OK \(body still arriving\)/);
    assert.match(open, /## response body\n\(not here yet\)/);
  });
});

describe('netbridge mcp: gRPC calls', () => {
  let collector;
  let agent;
  before(async () => {
    collector = await startCollector(0, { token: 'token' });
    // The message is protobuf: { 1: 'Shoe' }
    const message = { headers: { 'content-type': 'application/grpc' }, body: 'AAAAAAYKBFNob2U=', encoding: 'base64' };
    const call = (id, over) => ({
      id,
      phase: 'end',
      ts: Date.now(),
      durationMs: 5,
      pid: 1,
      source: 'http2',
      method: 'POST',
      url: `http://shop.test/shop.v1.Shop/${id}`,
      status: 200,
      reqHeaders: message.headers,
      reqBody: message.body,
      reqBodyEncoding: message.encoding,
      resHeaders: message.headers,
      ...over,
    });
    const events = [
      call('Get', { resBody: message.body, resBodyEncoding: message.encoding, resTrailers: { 'grpc-status': '0' } }),
      call('Missing', { resTrailers: { 'grpc-status': '5', 'grpc-message': 'no such product' } }),
      call('Nobody', { source: 'grpc', phase: 'error', status: undefined, resHeaders: undefined, error: 'no connection', grpc: { code: 14 } }),
      call('Came', { source: 'inbound', http2: true, status: 204 }),
    ];
    await fetch(`http://127.0.0.1:${collector.port}/ingest`, {
      method: 'POST',
      headers: { 'x-netbridge-token': 'token' },
      body: events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    });
    agent = startMcp({ NETBRIDGE_PORT: String(collector.port) });
  });
  after(async () => {
    await agent?.stop();
    await collector?.close();
  });

  it('are found by the name of their code, and by the HTTP status that says the same', async () => {
    const list = async (status) => (await agent.tool('list_requests', { status })).text.match(/(?<=Shop\/)\w+ {2}.*?(?= {2})/g);
    assert.deepEqual(await list('not_found'), ['Missing  NOT_FOUND']);
    assert.deepEqual(await list('4xx'), ['Missing  NOT_FOUND']);
    assert.deepEqual(await list('200, unavailable'), ['Get  OK', 'Nobody  UNAVAILABLE (no connection)']);
    assert.match((await agent.tool('list_hosts')).text, /3 calls {2}2 FAILED/);
  });

  it('show their messages, how they ended and the trailers', async () => {
    const show = async (id) => (await agent.tool('get_request', { id })).text;
    assert.match(await show('Get'), /## response body\n\(protobuf, with the numbers .*\)\n\{\n {2}"1": "Shoe"\n\}/);
    assert.match(await show('Missing'), /status: NOT_FOUND no such product, 5 ms\n.*## response trailers\ngrpc-status: 5\n/s);
    assert.match(await show('Nobody'), /status: UNAVAILABLE \(no connection\)/);
    assert.match(await show('Came'), /source: inbound over HTTP\/2, pid 1/);
  });
});

describe('netbridge mcp: which collector', () => {
  it("prefers the one running in the agent's directory, and names the others", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'netbridge-mcp-')));
    const [elsewhere, ...dirs] = ['elsewhere', 'shop', 'blog'].map((name) => path.join(root, name));
    const portOf = (dir, text) => new RegExp(`(\\d+) \\([^;]*in ${dir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\)`).exec(text)[1];
    for (const dir of [elsewhere, ...dirs]) fs.mkdirSync(dir);
    // Discovery looks at the default ports only.
    const runs = dirs.map((cwd) =>
      spawn(process.execPath, [CLI, '--', process.execPath, '-e', 'setTimeout(() => {}, 30_000)'], { cwd, stdio: 'ignore' })
    );
    const agents = dirs.map((cwd) => startMcp({ NETBRIDGE_PORT: '' }, cwd));
    try {
      for (const [i, agent] of agents.entries()) {
        const text = await waitFor(
          async () => {
            const { text } = await agent.tool('list_mocks');
            return dirs.every((dir) => text.includes(`in ${dir})`)) && text;
          },
          { label: 'both collectors' }
        );
        assert.ok(text.includes(`Using ${portOf(dirs[i], text)}, the closest to this directory`), text);
      }
      // From elsewhere they can be looked into, but changed only when that is meant.
      const visitor = startMcp({ NETBRIDGE_PORT: '' }, elsewhere);
      agents.push(visitor);
      const text = await waitFor(
        async () => {
          // Another collector on this machine may be the first one it finds, and just be ending.
          const { text, isError } = await visitor.tool('list_mocks');
          return !isError && dirs.every((dir) => text.includes(`in ${dir})`)) && text;
        },
        { label: 'an answer to somebody from elsewhere' }
      );
      const refused = await visitor.tool('clear_requests');
      assert.equal(refused.isError, true);
      assert.match(refused.text, /belongs? to this directory: .*Pass "port"/);
      const port = Number(portOf(dirs[0], text));
      assert.match((await visitor.tool('clear_requests', { port })).text, /cleared/);
    } finally {
      for (const agent of agents) await agent.stop();
      for (const run of runs) end(run);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
