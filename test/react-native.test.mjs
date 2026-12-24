/**
 * Apps on a phone, whose JavaScript comes from a Metro that runs under
 * netbridge. The phone is a stand-in (see fixtures/react-native/phone.mjs), and
 * so is Metro, unless there are projects with the real one:
 *
 *   NETBRIDGE_REACT_NATIVE=<folder> NETBRIDGE_EXPO=<folder> node test/run.mjs react-native
 *
 * The CI job "react-native" shows how to make them.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { FIXTURES, ROOT, end, runCli, settled, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const HERE = path.join(FIXTURES, 'react-native');
const PHONE = path.join(HERE, 'phone.mjs');
const METRO = [process.execPath, path.join(HERE, 'metro', 'src', 'Server.js')];
const PRELOAD = path.join(ROOT, 'dist', 'preload.js');
const BUNDLE = '/main.bundle?platform=android&dev=true&minify=false';

const RULES = [
  { id: 'm1', url: '/mocked', response: { status: 201, headers: { 'content-type': 'application/json' }, body: { mock: true } } },
  { id: 'm2', url: '/failing', fail: 'made to fail' },
  { id: 'm3', url: '/late', delayMs: 400 },
];
const MOCKED = /mocked|failing|late/i;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netbridge-rn-'));
const rulesFile = path.join(dir, 'mocks.json');
fs.writeFileSync(rulesFile, JSON.stringify(RULES));

let origin;
const started = [];
before(async () => {
  origin = await startOrigin();
});
after(async () => {
  for (const child of started) end(child);
  await origin?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Run the app on a phone to its end. Resolves with what each step got to see. */
async function runPhone(port, { env = {}, isMultipart = false, bundle = BUNDLE } = {}) {
  const args = [PHONE, `http://127.0.0.1:${port}${bundle}`, origin.url, ...(isMultipart ? ['multipart'] : [])];
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (err += c));
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, err);
  assert.equal(err, '');
  const seen = Object.fromEntries(out.trim().split('\n').map((line) => JSON.parse(line)));
  assert.ok(Object.keys(seen).length > 0, 'the app did nothing');
  return seen;
}

const without = (seen, names) => Object.fromEntries(Object.entries(seen).filter(([name]) => !names.test(name)));

/** The stand-in for Metro on its own, or with what `env` puts into it. */
async function startMetro(env = {}, args = []) {
  const child = spawn(METRO[0], [METRO[1], '0', ...args], { env: { ...process.env, NETBRIDGE_QUIET: '1', ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  started.push(child);
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  const port = Number(await waitFor(() => /Metro on (\d+)/.exec(out)?.[1], { label: 'Metro', intervalMs: 20 }));
  return { child, port };
}

/** The same under netbridge. */
async function startUnderNetbridge({ args = [], metro = [], env } = {}) {
  const cli = await runCli({ args, command: [...METRO, '0', ...metro], env, cwd: HERE });
  started.push(cli.child);
  cli.metro = Number(await waitFor(() => /Metro on (\d+)/.exec(cli.output)?.[1], { label: 'Metro', intervalMs: 20 }));
  return cli;
}

const get = (port, url, headers = {}, method = 'GET') =>
  new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path: url, headers, method, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject).end();
  });

const tokenIn = (bundle) => /__netbridge\/([\da-f]{48})\//.exec(bundle)?.[1];

/** What all steps of calls.js have to look like in the list. */
function checkList(list) {
  const call = (part) => {
    const found = list.filter((r) => r.url.endsWith(part));
    assert.equal(found.length, 1, `${part}: ${found.length}`);
    return found[0];
  };
  const lineOf = (r) => `${r.stack?.[0]?.file} ${r.stack?.[0]?.name}`;

  const first = call('/json?n=1');
  assert.equal(first.status, 200);
  assert.equal(first.resBody, '{"route":"json","ok":true}');
  assert.equal(first.resHeaders['content-type'], 'application/json');
  assert.equal(lineOf(first), 'calls.js viaFetch');
  assert.ok(first.stack.some(({ name }) => /\bgetProducts$/.test(name)), JSON.stringify(first.stack));
  const text = fs.readFileSync(path.join(HERE, 'calls.js'), 'utf8').split('\n');
  assert.match(text[first.stack[0].line - 1], /await fetch\(/);

  const post = call('/echo?n=2');
  assert.equal(post.method, 'POST');
  assert.equal(post.reqBody, '{"name":"Zoë ✓"}');
  assert.doesNotMatch(JSON.stringify(post.reqHeaders), /abc\.def/);
  assert.match(post.resBody, /Zoë ✓/);

  assert.match(call('/gzip').resBody, /compressed/);
  assert.equal(call('/big?kb=3').resBody.length, 3072);
  assert.equal(call('/moved?n=3').status, 200);
  assert.equal(call('/nothing').status, 404);
  assert.equal(call('/boom').state, 'error');
  assert.match(call('/echo?n=4').reqBody, /name="title"[\s\S]*a form/);
  assert.equal(call('/json?n=5').reqHeaders['x-one'], '1');
  assert.equal(call('/big?kb=2').resBody.length, 2048);
  assert.equal(call('/echo?n=6').reqBody, 'hi');
  const stream = call('/slow?times=4');
  assert.equal(stream.resBody, 'xxxx');
  assert.ok(stream.resChunks.length > 1);
  assert.equal(call('/slow?times=30').error, 'timeout');
  for (const cancelled of ['/slow?times=31', '/slow?times=32']) assert.equal(call(cancelled).cancelled, true, cancelled);
  for (const n of [7, 8, 9]) assert.equal(call(`/json?n=${n}`).state, 'done');
  const big = call('/big?kb=300');
  assert.equal(big.resBody.length, 256 * 1024);
  assert.equal(big.resBodySize, 300 * 1024);

  for (const n of [1, 2]) {
    assert.equal(call(`/mocked?n=${n}`).mockAction, 'response');
    assert.equal(call(`/mocked?n=${n}`).status, 201);
    assert.equal(call(`/mocked?n=${n}`).resBody, '{"mock":true}');
    assert.equal(call(`/failing?n=${n}`).error, 'made to fail');
  }
  assert.ok(call('/late?n=1').durationMs >= 390);
  assert.equal(call('/late?n=2').error, 'timeout');
  // Not what goes on between the phone and Metro.
  assert.ok(!list.some((r) => /__netbridge|symbolicate|\.bundle/.test(r.url)));
  return call;
}

/** What the app sees of the rules. */
function checkMocks(seen) {
  assert.deepEqual([seen.mocked.status, seen.mocked.url, seen.mocked.body], [201, '/mocked?n=1', '{"mock":true}']);
  assert.deepEqual([seen.mockedXhr.seen, seen.mockedXhr.url, seen.mockedXhr.text], [['load'], '/mocked?n=2', '{"mock":true}']);
  assert.ok(seen.failing.failed);
  assert.deepEqual(seen.failingXhr.seen, ['error']);
  assert.equal(seen.late.isLate, true);
  assert.deepEqual(seen.lateTimeout.seen, ['timeout']);
}

describe('an app on a phone', () => {
  let alone;
  let cli;
  before(async () => {
    const metro = await startMetro();
    alone = await runPhone(metro.port);
    cli = await startUnderNetbridge({ args: ['--mocks', rulesFile] });
  });
  after(() => cli?.stop());

  it('sees the same with netbridge, and its calls are in the list', async () => {
    const seen = await runPhone(cli.metro, { isMultipart: true });
    assert.deepEqual(without(seen, MOCKED), without(alone, MOCKED));
    checkMocks(seen);
    const list = await cli.waitForRequests((l) => l.length >= 31 && l.every(settled));
    const call = checkList(list);

    // expo/fetch
    assert.deepEqual([seen.expoMocked, seen.expoFailing, seen.expoLate], [[201, '/mocked?n=3', '{"mock":true}'], 'made to fail', [[404, '/late?n=3', ''], true]]);
    assert.equal(call('/json?n=20').resBody, '{"route":"json","ok":true}');
    assert.equal(call('/json?n=20').stack[0].file, 'calls.js');
    assert.equal(call('/echo?n=21').reqBody, 'Zoë');
    assert.equal(call('/echo?n=21').reqHeaders['x-one'], '1');
    assert.match(call('/echo?n=21').resBody, /Zoë/);
    assert.equal(call('/slow?times=5').resBody, 'xxxxx');
    assert.ok(call('/slow?times=33').cancelled);
    assert.equal(call('/boom?n=1').state, 'error');
    assert.equal(call('/mocked?n=3').resBody, '{"mock":true}');
    assert.equal(call('/failing?n=3').error, 'made to fail');
    assert.ok(call('/late?n=3').durationMs >= 390);
  });

  it('gets rules that are made while it runs', async () => {
    const isIn = () => cli.requests().then((l) => l.some((r) => r.url.includes('/slow?times=4')));
    await fetch(`${cli.base}/api/requests`, { method: 'DELETE' });
    const running = runPhone(cli.metro, { env: { PHONE_STEPS: 'xhrStream,xhrTimeout,looks,unread,expoText' } });
    await waitFor(isIn);
    await fetch(`${cli.base}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'new', url: '/json?n=20', response: { status: 418, body: 'tea' } }) });
    const seen = await running;
    assert.deepEqual(seen.expoText, [418, '/json?n=20', 'tea']);
    await fetch(`${cli.base}/api/mocks/new`, { method: 'DELETE' });
  });

  it('gets the script only in a development bundle for a phone', async () => {
    const phone = { host: '192.168.1.20:8081' };
    const bundle = (url, headers = phone) => get(cli.metro, url, headers);
    const { body, headers } = await bundle(BUNDLE);
    assert.ok(tokenIn(body));
    assert.equal(Number(headers['content-length']), Buffer.byteLength(body));
    assert.match(body, /http:\/\/192\.168\.1\.20:8081\/__netbridge\//);
    // No line has moved.
    const plain = (await bundle(BUNDLE.replace('android', 'web'))).body;
    assert.equal(body.split('\n').length, plain.split('\n').length);
    assert.equal(tokenIn(plain), undefined);

    for (const other of ['&dev=false', '&modulesOnly=true', '&runModule=false']) {
      assert.equal(tokenIn((await bundle(BUNDLE.replace('&dev=true', other))).body), undefined, other);
    }
    assert.equal(tokenIn((await bundle('/main.bundle?dev=true')).body), undefined, 'no platform');
    // A page that has its own name point to this machine.
    assert.equal(tokenIn((await bundle(BUNDLE, { host: 'evil.example:8081' })).body), undefined);
    assert.ok(tokenIn((await bundle(BUNDLE, { host: 'my-mac.local:8081' })).body));
    // What a phone kept from before may have another token.
    const again = await bundle(BUNDLE, { ...phone, 'if-modified-since': headers['last-modified'] });
    assert.equal(again.status, 200);
  });

  it('keeps out who does not know the token, and web pages', async () => {
    const host = `127.0.0.1:${cli.metro}`;
    const token = tokenIn((await get(cli.metro, BUNDLE, { host })).body);
    const upgrade = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==', 'sec-websocket-version': '13' };
    const connect = (url, headers = {}) =>
      new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: cli.metro, path: url, agent: false, headers: { host, ...upgrade, ...headers } });
        req.on('upgrade', (_, socket) => {
          socket.destroy();
          resolve('open');
        });
        req.on('error', () => resolve('refused'));
        req.on('response', () => resolve('refused'));
        req.end();
      });
    const calls = `/__netbridge/${token}/calls?now=1&bundle=x`;
    assert.equal(await connect(calls), 'open');
    assert.equal(await connect(calls, { origin: `http://${host}` }), 'open');
    assert.equal(await connect(calls, { origin: 'http://evil.example' }), 'refused');
    assert.equal(await connect(calls, { host: 'evil.example' }), 'refused');
    assert.equal(await connect(calls.replace(token, 'a'.repeat(48))), 'refused');

    assert.equal((await get(cli.metro, `/__netbridge/${token}/mock/m1`)).status, 201);
    assert.equal((await get(cli.metro, `/__netbridge/${token}/mock/m1`, { origin: 'http://evil.example' })).status, 404);
    // All else is Metro's to answer, and none of it is the collector's.
    for (const url of ['/__netbridge/', `/__netbridge/${'b'.repeat(48)}/mock/m1`, `/__netbridge/${token}/api/requests`, `/__netbridge/${token}/mock/../api/requests`]) {
      const { status, body } = await get(cli.metro, url);
      assert.deepEqual([status, body.startsWith('Metro has no ')], [404, true], url);
    }
  });

  it('takes nothing from a connection that makes no sense', async () => {
    const before = (await cli.requests()).length;
    const token = tokenIn((await get(cli.metro, BUNDLE)).body);
    const open = () =>
      new Promise((resolve) => {
        const socket = net.connect(cli.metro, '127.0.0.1');
        socket.on('error', () => {});
        socket.write(`GET /__netbridge/${token}/calls?now=${Date.now()}&bundle= HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n`);
        socket.once('data', () => resolve(socket));
      });
    const frame = (text) => {
      const data = Buffer.from(text);
      const head = Buffer.alloc(8);
      head.writeUInt16BE(0x81fe, 0);
      head.writeUInt16BE(data.length, 2);
      return Buffer.concat([head, data]); // the mask is 0
    };
    // Not masked, and one that would be 2 GB long.
    for (const bytes of [[0x81, 5, 1, 2, 3, 4, 5], [0x81, 0xff, 0, 0, 0, 0, 0x80, 0, 0, 0, 0, 0, 0, 0]]) {
      const socket = await open();
      const closed = new Promise((resolve) => socket.on('close', resolve));
      socket.write(Buffer.from(bytes));
      await closed;
    }
    const socket = await open();
    const start = { n: 1, phase: 'start', ts: Date.now(), method: 'GET', url: 'http://a.test/x' };
    for (const text of ['{', '[]', 'null', '{"n":1}', JSON.stringify({ ...start, phase: 'other' }), JSON.stringify({ ...start, url: 5 }), JSON.stringify({ ...start, n: 'x' })]) socket.write(frame(text));
    // A phone has calls to tell of, and no requests that a server got. Its lines are what Metro says they are.
    socket.write(frame(JSON.stringify({ ...start, source: 'inbound', parentId: 'x', stack: [{ file: '/etc/passwd', line: 1 }], frames: [['a', 1, 1, 'file:///etc/passwd'], 'x'], headers: [['a', 'b'], ['c'], 7] })));
    const list = await cli.waitForRequests((l) => l.length > before);
    socket.destroy();
    assert.equal(list.length, before + 1);
    const { url, source, stack, parentId, reqHeaders } = list[list.length - 1];
    assert.deepEqual({ url, source, parentId, reqHeaders }, { url: 'http://a.test/x', source: 'http', parentId: undefined, reqHeaders: { a: 'b' } });
    assert.doesNotMatch(JSON.stringify(stack ?? []), /passwd/);
    // The phone is gone, and so is the call.
    await cli.waitForRequests((l) => l.every(settled));
  });

  it('goes on when a part of netbridge fails', async () => {
    const parts = {
      'no connection': 'WebSocket = function () { throw new Error("no") }',
      'a connection that fails': 'WebSocket = function () { setTimeout(() => { this.onerror({}); this.onclose({}); }) }',
      'nothing can be sent': 'WebSocket.prototype.send = () => { throw new Error("no") }',
      'no WeakMap': 'WeakMap.prototype.get = () => { throw new Error("no") }',
      'no lines': 'Object.defineProperty(Error.prototype, "stack", { get() { throw new Error("no") } })',
      'a frozen prototype': 'Object.freeze(XMLHttpRequest.prototype)',
      'an XMLHttpRequest of another kind': 'delete XMLHttpRequest.prototype.__didReceiveIncrementalData; XMLHttpRequest.prototype.__didReceiveIncrementalData = undefined',
      'no modules to look for': '__r.getModules = () => { throw new Error("no") }',
      'native code that takes no listeners': 'expo.modules.ExpoFetchModule.NativeResponse.prototype.addListener = () => { throw new Error("no") }',
    };
    const names = 'getProducts,postOrder,bytes,refused,xhrText,xhrTimeout,abortedFetch,sameRequestTwice,expoText,expoPost,expoRefused';
    const expected = Object.fromEntries(names.split(',').map((name) => [name, alone[name]]));
    await Promise.all(Object.entries(parts).map(async ([part, code]) => {
      assert.deepEqual(await runPhone(cli.metro, { env: { PHONE_BREAK: code, PHONE_STEPS: names } }), expected, part);
    }));
  });
});

describe('Metro under netbridge', () => {
  const STEPS = 'getProducts,xhrStream,expoText';

  it('shows the calls without their lines when it cannot tell them', async () => {
    const cli = await startUnderNetbridge({ metro: ['nonsense'] });
    await runPhone(cli.metro, { env: { PHONE_STEPS: STEPS } });
    const list = await cli.waitForRequests((l) => l.length >= 3 && l.every(settled));
    assert.ok(list.every((r) => r.stack === undefined && r.status === 200));
    await cli.stop();
  });

  it('works without a collector, and with one that is slow', async () => {
    const slow = await startSlowCollector();
    const gone = await startSlowCollector();
    gone.close();
    const alone = await runPhone((await startMetro()).port, { env: { PHONE_STEPS: STEPS } });
    for (const { port } of [slow, gone]) {
      const env = { NETBRIDGE_PORT: String(port), NETBRIDGE_TOKEN: 'x', NODE_OPTIONS: `--require ${JSON.stringify(PRELOAD)}` };
      const { port: metro, child } = await startMetro(env);
      const start = Date.now();
      assert.deepEqual(await runPhone(metro, { env: { PHONE_STEPS: STEPS } }), alone);
      assert.ok(Date.now() - start < 8000);
      child.kill();
    }
    slow.close();
  });

  it('ends as fast as ever with a phone connected', { skip: process.platform === 'win32' }, async () => {
    const cli = await startUnderNetbridge();
    const phone = runPhone(cli.metro, { env: { PHONE_STEPS: 'xhrText', PHONE_STAYS: '2500' } });
    await cli.waitForRequests((l) => l.length === 1);
    const start = Date.now();
    cli.child.kill('SIGTERM');
    assert.equal((await cli.exited).code, 143);
    assert.ok(Date.now() - start < 2000);
    // The app doesn't mind.
    await phone;
  });

  it('leaves the bundles of other servers alone', async () => {
    const code = `const http = require('http');
      http.createServer((req, res) => {
        res.setHeader('x-metro-delta-id', '1');
        res.end(JSON.stringify(req.headers) + '\\n__r(0);\\n__r(1);');
      }).listen(0, '127.0.0.1', function () { console.log('Metro on ' + this.address().port) });`;
    const cli = await runCli({ command: [process.execPath, '-e', code] });
    const port = Number(await waitFor(() => /Metro on (\d+)/.exec(cli.output)?.[1]));
    const { body } = await get(port, BUNDLE, { 'accept-encoding': 'gzip', 'if-modified-since': 'x' });
    assert.match(body, /"accept-encoding":"gzip","if-modified-since":"x"/);
    assert.equal(tokenIn(body), undefined);
    await cli.stop();
  });

  it('has a script of one line', () => {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'dist', 'phone.js'), 'utf8').trim(), /[\r\n]/);
  });
});

// ---------------------------------------------------------------------------
// The real Metro
// ---------------------------------------------------------------------------

// Without npx: a signal to that one leaves Metro running, with netbridge or without.
const PROJECTS = [
  { name: 'React Native', folder: process.env.NETBRIDGE_REACT_NATIVE, bin: 'react-native/cli.js' },
  { name: 'Expo', folder: process.env.NETBRIDGE_EXPO, bin: 'expo/bin/cli' },
];

for (const { name, folder, bin } of PROJECTS) {
  describe(`${name}, with its own Metro`, { skip: !folder && 'there is no project' }, () => {
    const env = { CI: '1', EXPO_NO_TELEMETRY: '1', EXPO_OFFLINE: '1', ORIGIN: '' };
    const isExpo = name === 'Expo';
    const command = (port) => [process.execPath, path.join(folder, 'node_modules', bin), 'start', '--port', port, '--max-workers', '2'];

    /** Its version, which the native code has to have too. */
    const version = () => JSON.parse(fs.readFileSync(path.join(folder, 'node_modules/react-native/package.json'), 'utf8')).version.split('.')[1];
    const freePort = () => new Promise((resolve) => {
      const server = net.createServer().listen(0, () => {
        const { port } = server.address();
        server.close(() => resolve(String(port)));
      });
    });
    const isUp = (port) => waitFor(async () => (await get(port, '/status')).body.includes('running'), { label: 'Metro', timeoutMs: 60_000 });

    it('sees the same with netbridge, and its calls are in the list', async () => {
      env.ORIGIN = origin.url;
      const port = await freePort();
      const [file, ...args] = command(port);
      const metro = spawn(file, args, { cwd: folder, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      started.push(metro);
      let said = '';
      for (const stream of [metro.stdout, metro.stderr]) stream.setEncoding('utf8').on('data', (text) => (said += text));
      let alone;
      try {
        await isUp(port).catch((error) => assert.fail(`${error.message}\nMetro said: ${said}`));
        alone = await runPhone(port, { env: { PHONE_RN: version() } });
      } finally {
        end(metro);
      }

      const other = await freePort();
      const cli = await runCli({ args: ['--mocks', rulesFile], command: command(other), cwd: folder, env });
      started.push(cli.child);
      await isUp(other);
      const seen = await runPhone(other, { isMultipart: true, env: { PHONE_RN: version() } });
      assert.deepEqual(without(seen, MOCKED), without(alone, MOCKED));
      checkMocks(seen);

      if (isExpo) {
        const { status, body } = await get(other, '/api/orders');
        assert.deepEqual([status, JSON.parse(body).from], [200, 'api']);
      }
      const list = await cli.waitForRequests((l) => l.some((r) => r.url.includes('/echo?n=14')) && l.every(settled));
      const call = checkList(list.filter((r) => r.url.startsWith(origin.url)));
      const lineOf = (r) => r.stack?.[0]?.file;
      assert.equal(lineOf(call('/echo?n=10')), 'libraries.js');
      assert.equal(lineOf(call('/json?n=11')), 'libraries.js');
      assert.equal(lineOf(call('/terse?n=12')), 'libraries.js');
      assert.equal(lineOf(call('/json?n=13')), 'libraries.js');
      assert.match(call('/echo?n=14').reqBody, /query Products/);
      if (isExpo) {
        assert.equal(lineOf(call('/json?n=20')), 'expo.js');
        assert.ok(settled(call('/slow?times=6')));
        const api = call('/json?n=api');
        assert.match(lineOf(api), /app\/api\/orders\+api\.[jt]s/);
        assert.match(list.find((r) => r.id === api.parentId).url, /\/api\/orders$/);
      }
      await cli.stop();
    });
  });
}
