/**
 * Apps in Go. They must not notice netbridge, and their calls have to be in the
 * list, each under the request it was made for. Without Go on this machine the
 * tests are left out. The one that NETBRIDGE_TEST_GO names has to work, and gets
 * the modules that the app for gRPC needs, see ci.yml.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { FIXTURES, ROOT, runCli, settled, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const given = process.env.NETBRIDGE_TEST_GO;
const APP = path.join(FIXTURES, 'go');
const GRPC_APP = path.join(FIXTURES, 'go-grpc');
const WEB_APPS = path.join(FIXTURES, 'go-web');
const OURS = path.join(ROOT, 'dist', 'agents', 'go', 'bin', 'go');
/** Files that netbridge makes for Go. They are kept, as Go needs a while with each new set of them. */
const CACHE = path.join(ROOT, 'node_modules', '.cache', 'go');

function findGo() {
  if (process.platform === 'win32') return undefined;
  const { stdout } = spawnSync(given ?? 'go', ['env', 'GOROOT', 'GOVERSION'], { encoding: 'utf8' });
  const [root, version] = (stdout ?? '').split('\n');
  const minor = Number(/^go1\.(\d+)/.exec(version)?.[1]);
  return minor >= 22 ? { root, minor, bin: path.join(root, 'bin') } : undefined;
}

const go = findGo();
/** Whether all modules of an app are on this machine, or may be downloaded. */
const hasModules = (cwd) => spawnSync(path.join(go.bin, 'go'), ['list', '-deps', './...'], { cwd, env: { ...process.env, GOTOOLCHAIN: 'local', ...(!given && { GOPROXY: 'off' }) } }).status === 0;
const grpcSkip = go && !hasModules(GRPC_APP) && 'its modules are not there, or for a newer Go';
const webSkip = go && !hasModules(WEB_APPS) && 'its modules are not there, or for a newer Go';
/** https://github.com/air-verse/air, which builds an app again whenever a file changes. */
const air = [process.env.NETBRIDGE_TEST_AIR, ...process.env.PATH.split(path.delimiter).map((folder) => path.join(folder, 'air'))].find((file) => file && fs.existsSync(file));

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
const SOURCE = fs.readFileSync(path.join(APP, 'main.go'), 'utf8').split('\n');

/** Text without the ports, which are others each time. */
const same = (text) => text.replace(/127\.0\.0\.1:\d+/g, 'HOST');

describe('an app in Go', { skip: !given && ((process.env.CI && 'another job in CI does this') || (!go && 'not installed, or too old')) }, () => {
  let origin;
  let dir;
  let env;
  const built = {};
  /** The real go command, without our own in front of it. */
  let real;

  /** Run a program to its end. Resolves with what it printed, and how it ended. */
  function run(command, args = [], { cwd = APP, more = {} } = {}) {
    const child = spawn(command, args, { cwd, env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (out[name] += text));
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ stdout: same(out.stdout), stderr: same(out.stderr), ended: signal ?? `exit code ${code}` }));
    });
  }

  /** What our `go` needs to do its work. */
  const inFront = { NETBRIDGE_PORT: '1', NETBRIDGE_NODE: process.execPath, NETBRIDGE_DEBUG: '1' };

  async function build(name, folder, { by = real, more, cwd = APP, flags = [] } = {}) {
    const file = path.join(dir, name);
    const { ended, stderr } = await run(by, ['build', ...flags, '-o', file, folder], { cwd, more });
    assert.equal(ended, 'exit code 0', stderr);
    return file;
  }

  /** Both programs of a folder: as ever, and as it is under netbridge. */
  async function both(name, folder, cwd) {
    built[name] ??= Promise.all([build(name, folder, { cwd }), build(`${name}-ours`, folder, { by: OURS, more: inFront, cwd })]);
    const [plain, ours] = await built[name];
    return { plain, ours };
  }

  /** Run a command under netbridge, with the calls it has in the end. `look` gets it before it stops. */
  async function under(command, { more = {}, cwd = APP, options = [], timeoutMs = 100_000, look } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: { ...env, ...more }, cwd });
    try {
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(nb.printed.stderr), { timeoutMs, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
      await look?.(nb);
      const stderr = nb.printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
      const details = await Promise.all(calls.map(async ({ id }) => (await fetch(`${nb.base}/api/requests/${id}`)).json()));
      return { stdout: same(nb.printed.stdout), stderr: same(stderr), ended: end.exec(nb.printed.stderr)[1], calls: details };
    } finally {
      await nb.stop();
    }
  }

  before(async () => {
    assert.ok(go, `${given} is no Go that netbridge works with`);
    origin = await startOrigin();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-go-')));
    real = path.join(go.bin, 'go');
    // Version managers would choose another one by the folder.
    const PATH = [go.bin, ...process.env.PATH.split(path.delimiter)].join(path.delimiter);
    env = { ...process.env, PATH, ORIGIN: origin.url, XDG_CACHE_HOME: CACHE, GOTOOLCHAIN: 'local', GOWORK: 'off' };
    for (const name of ['NETBRIDGE_PORT', 'NETBRIDGE_NODE']) delete env[name];
  });
  after(async () => {
    await origin?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const caseOf = ({ url }) => new URL(url).searchParams.get('case');

  describe('that calls others in many ways', () => {
    let plain;
    let idle;
    let seen;
    before(async () => {
      const app = await both('app', '.');
      [plain, idle] = await Promise.all([run(app.plain), run(app.ours)]);
      seen = await under([app.ours], { more: { NETBRIDGE_DEBUG: '1' } });
    });

    it('sees nothing of netbridge', () => {
      const { calls, ...rest } = seen;
      assert.deepEqual(rest, plain);
      assert.equal(plain.ended, 'exit code 0');
      assert.ok(calls.length > 40);
    });

    it('runs as ever without netbridge', () => assert.deepEqual(idle, plain));

    // The calls of each case of main.go: what was sent, and what came of it.
    const JSON_ = '> 200 OK {"route":"json","ok":true}';
    const echo = (body) => `/echo ${body} > 200 OK ${JSON.stringify({ echoed: body })}`;
    const EXPECTED = {
      get: [`GET /json ${JSON_}`],
      post: [`POST ${echo('hello ü')}`],
      form: [`POST ${echo('a=1&b=%C3%BC')}`],
      stream_up: [`PUT ${echo('one two three')}`],
      file_up: [`POST ${echo('from a file')}`],
      big_up: [/^POST \/echo u+ > 200 OK \{"echoed":"u+$/],
      gzip: ['GET /gzip > 200 OK {"route":"gzip","compressed":true}'],
      gzip_by_hand: ['GET /gzip > 200 OK {"route":"gzip","compressed":true}'],
      head: ['HEAD /json > 200 OK'],
      not_found: ['GET /nowhere > 404 Not Found'],
      moved: ['GET /moved > 302 Found it is somewhere else', `GET /json ${JSON_}`],
      big: [/^GET \/big > 200 OK b{1000,}$/],
      byte_by_byte: [`GET /json ${JSON_}`],
      given_up: ['GET /slow > 200 OK x cancelled'],
      refused: ['GET / > dial tcp 127.0.0.1:1: connect: connection refused'],
      boom: ['POST /boom x > EOF'],
      too_slow: [/^GET \/slow > (200 OK x* ?)?.*context deadline exceeded/],
      context_over: [/^GET \/slow > (200 OK x* ?)?context deadline exceeded$/],
      cancel_request: ['GET / > net/http: request canceled'],
      cancel_body: ['GET / > 200 OK x net/http: request canceled'],
      large_up: [/^POST \/ u+ > 200 OK 33554432$/],
      trailers_up: ['POST / then > 200 OK thenmap[X-Sum:[4]]'],
      continue: ['POST / may I > 200 OK may I', 'POST / may I > 417 Expectation Failed'],
      again: Array(2).fill('PUT / twice > 200 OK ok'),
      body_moves: ['POST /from still here > 307 Temporary Redirect', 'POST /to still here > 200 OK still here'],
      never_closed: Array(2).fill(/^GET \/json > 200 OK/),
      in_init: [`GET /json ${JSON_}`],
      same_request: ['GET /json > 200 OK cancelled'],
      wrapped: [`GET /json ${JSON_}`],
      traced: [`GET /json ${JSON_}`],
      upgrade: ['GET / > 101 Switching Protocols'],
      http2: ['POST / over two > 201 HTTP/2.0 over two'],
      tls_refused: [/^GET \/ > tls: failed to verify certificate/],
      broken_reader: ['POST /echo half > a bug of the app'],
      at_once: Array(20).fill(`GET /json ${JSON_}`),
      in_a_package: ['GET /json > 200 OK cancelled'],
      server: [...Array(2).fill(/^GET \/page > 202 Accepted served \d$/), ...Array(7).fill(`GET /json ${JSON_}`)],
      panics: ['POST / x > EOF', 'GET /json > 200 OK cancelled'],
      goroutines: Array(3).fill(`GET /json ${JSON_}`),
    };
    const told = ({ method, url, reqBody, status, statusText, resBody, cancelled, error }) =>
      [method, new URL(url).pathname, reqBody, '>', status, statusText, resBody, cancelled && 'cancelled', error].filter(Boolean).join(' ');

    it('has each call in the list', () => {
      const calls = seen.calls.filter(({ source }) => source !== 'inbound');
      // The one of the child is made by a process of its own.
      const all = { ...EXPECTED, get: Array(2).fill(EXPECTED.get[0]) };
      for (const [name, wanted] of Object.entries(all)) {
        const found = calls.filter((call) => caseOf(call) === name).map(told);
        const missing = wanted.filter((one) => {
          const i = one instanceof RegExp ? found.findIndex((text) => one.test(text)) : found.indexOf(one);
          if (i >= 0) found.splice(i, 1);
          return i < 0;
        });
        assert.deepEqual({ missing, others: found }, { missing: [], others: [] }, name);
      }
    });

    const callOf = (name) => seen.calls.find((call) => caseOf(call) === name && call.source !== 'inbound');

    it('has the headers as they went out', () => {
      const { reqHeaders, resHeaders } = callOf('form');
      assert.deepEqual([reqHeaders['content-type'], reqHeaders['content-length'], reqHeaders['user-agent'], reqHeaders['accept-encoding']].flat(), [
        'application/x-www-form-urlencoded', '12', 'Go-http-client/1.1', 'gzip',
      ]);
      assert.equal(String(resHeaders['content-type']), 'application/json');
      assert.equal(String(callOf('stream_up').reqHeaders['transfer-encoding']), 'chunked');
      assert.equal(String(callOf('wrapped').reqHeaders['x-added']), 'on the way');
      assert.equal(String(callOf('gzip').resHeaders['content-encoding']), 'gzip');
      const { http2, resTrailers } = callOf('http2');
      assert.deepEqual([http2, String(resTrailers['x-after'])], [true, 'that']);
    });

    it('has the line that each call was made from', () => {
      for (const call of seen.calls.filter(({ source }) => source !== 'inbound')) {
        const [{ file, line }] = call.stack;
        if (caseOf(call) === 'in_a_package') {
          assert.deepEqual(call.stack.slice(0, 2).map((one) => [one.file, one.line, one.name]), [['shop/shop.go', 12, 'client.fetch'], ['shop/shop.go', 17, 'Get']]);
          continue;
        }
        assert.equal(file, 'main.go');
        assert.match(SOURCE[line - 1], /http\.\w|client\.|RoundTrip|\.Do\(|\.Get\(|\.Post\(/, `${call.url} is from line ${line}`);
      }
    });

    it('puts the calls of a server under the request they were made for', () => {
      const calls = seen.calls.filter((call) => caseOf(call) === 'server');
      const inbound = calls.filter(({ source }) => source === 'inbound');
      assert.deepEqual(inbound.map(({ method, status }) => [method, status]), [['GET', 202], ['GET', 202]]);
      const under = (id) => calls.filter(({ parentId }) => parentId === id).map(({ url }) => new URL(url).searchParams.get('by'));
      assert.deepEqual(inbound.map(({ id }) => under(id)), [1, 2].map((id) => [`handler${id}`, `goroutine${id}`, `worker${id}`]));
      assert.equal(calls.find(({ url }) => url.includes('by=nobody')).parentId, undefined);
    });
  });

  describe('with mock rules', () => {
    const rules = [
      { method: 'POST', url: '*shop.test/orders', response: { status: 201, headers: { 'x-from': 'mock' }, body: 'made' } },
      { url: 'shop.test/moved', response: { status: 303, headers: { location: 'http://shop.test/orders?to' }, body: '' } },
      { url: '*orders?to', response: { status: 200, headers: { 'x-from': 'target' }, body: 'here' } },
      { url: 'shop.test/down', fail: 'no shoes today' },
      { url: '/echo?slow', delayMs: 400 },
      { url: 'shop.test/slow', delayMs: 300, response: { status: 200, body: 'late' } },
    ];

    it('gets what they say', async () => {
      // Whether errors.Is() takes a timeout for context.DeadlineExceeded, which it doesn't in Go 1.22.
      const isDeadline = /func \(e \*timeoutError\) Is/.test(fs.readFileSync(path.join(go.root, 'src/net/http/transport.go'), 'utf8'));
      const app = await both('mocks', './mocks');
      const file = path.join(dir, 'mocks.json');
      fs.writeFileSync(file, JSON.stringify(rules));
      const { stdout, ended, calls } = await under([app.ours], { options: ['--mocks', file] });
      const lines = stdout.replaceAll(same(origin.url), 'ORIGIN').trim().split('\n');
      assert.deepEqual(lines, [
        'answered | 201 Created mock made <nil> http://shop.test/orders true 0',
        'streamed | 201 Created mock made <nil> https://shop.test/orders true 0',
        'moved | 200 OK target here <nil> http://shop.test/orders?to false 0',
        'down | Post "http://shop.test/down": dial tcp: connect: connection refused (no shoes today) true false false 0',
        'slow | 200 OK  {"echoed":"x"} <nil> ORIGIN/echo?slow true 4',
        `slow for the client | Post "ORIGIN/echo?slow": context deadline exceeded (Client.Timeout exceeded while awaiting headers) false ${isDeadline} true 1`,
        `slow for the transport | Post "ORIGIN/echo?slow": net/http: timeout awaiting response headers false ${isDeadline} true 1`,
        'slow answer | 200 OK  late <nil> http://shop.test/slow true 3',
        `slow for the user | Post "ORIGIN/echo?slow": ${go.minor < 23 ? 'context canceled' : 'the user left'} false false false 1`,
        'not mocked | 200 OK  {"echoed":"x"} <nil> ORIGIN/echo?real true 0',
        'own true <nil>',
      ]);
      assert.equal(ended, 'exit code 0');
      assert.deepEqual(
        calls.map(({ mockAction, status, reqBody, error }) => [mockAction, status, reqBody || undefined, error].filter((one) => one !== undefined).join(' ')),
        [
          'response 201 two shoes', 'response 201 two shoes', 'response 303', 'response 200',
          'fail x dial tcp: connect: connection refused (no shoes today)', 'delay 200 x',
          'delay x context deadline exceeded', 'delay x net/http: timeout awaiting response headers', 'response 200', `delay x ${go.minor < 23 ? 'context canceled' : 'the user left'}`, '200 x',
        ]
      );
    });
  });

  describe('at its end', { concurrency: 2 }, () => {
    for (const how of ['returns', 'exit', 'fatal', 'panics', 'in_a_goroutine', 'killed', 'at_once', 'first']) {
      it(`has told all: ${how}`, async () => {
        const app = await both('ends', './ends');
        const [plain, { calls, ...seen }] = [await run(app.plain, [how]), await under([app.ours, how])];
        const clean = (one) => ({ stdout: one.stdout, stderr: one.stderr.replace(/0x[0-9a-f]+/g, '0x').replace(/goroutine \d+/g, 'goroutine'), ended: one.ended });
        assert.deepEqual(clean(seen), clean(plain));
        assert.deepEqual(calls.map(({ status, resBody }) => [status, resBody]), [[200, '{"route":"json","ok":true}']]);
      });
    }

    it('makes a last call after a signal', async () => {
      const app = await both('ends', './ends');
      const nb = await runCli({ args: ['--keep-open'], command: [app.ours, 'graceful'], env });
      await waitFor(() => nb.printed.stdout.includes('ready'));
      nb.child.kill('SIGINT');
      await waitFor(() => /command ended/.test(nb.printed.stderr));
      const calls = await nb.waitForRequests((list) => list.length === 2 && list.every(settled));
      assert.deepEqual(calls.map(caseOf), ['graceful', 'last']);
      assert.match(nb.output, /interrupt\n[\s\S]*exit code 5/);
      await nb.stop();
    });
  });

  describe('with a collector', () => {
    const program = async () => (await both('ends', './ends')).ours;
    const at = (port) => ({ more: { NETBRIDGE_PORT: String(port), NETBRIDGE_TOKEN: 'x' } });

    it('that is not there', async () => {
      const { stdout, stderr, ended } = await run(await program(), ['quick'], at(1));
      assert.deepEqual([stdout, ended], ['end\n', 'exit code 0']);
      assert.ok(Number(stderr) < 1000, `${stderr} ms`);
    });

    it('that is slow to answer', async () => {
      const slow = await startSlowCollector({ after: 500 });
      const { stdout, stderr, ended } = await run(await program(), ['quick'], at(slow.port));
      assert.deepEqual([stdout, ended], ['end\n', 'exit code 0']);
      assert.ok(Number(stderr) >= 400 && Number(stderr) < 2000, `${stderr} ms`);
      assert.deepEqual(slow.told.map(({ phase, isEarly }) => [phase, isEarly]), ['start', 'request', 'response', 'body', 'end'].map((phase) => [phase, false]));
      slow.close();
    });

    it('that never answers', async () => {
      const slow = await startSlowCollector();
      const began = Date.now();
      const { stdout, stderr, ended } = await run(await program(), ['quick'], at(slow.port));
      assert.deepEqual([stdout, ended], ['end\n', 'exit code 0']);
      assert.ok(Number(stderr) < 3000, `${stderr} ms`);
      assert.ok(Date.now() - began < 6000);
      assert.deepEqual(slow.told, []);
      slow.close();
    });

    it('that takes in no more', async () => {
      const slow = await startSlowCollector({ after: 1 });
      const running = run(await program(), ['many'], at(slow.port));
      await waitFor(() => slow.told.length > 10, { intervalMs: 5 });
      slow.pause();
      const { stdout, ended } = await running;
      assert.deepEqual([stdout, ended], ['end\n', 'exit code 0']);
      slow.close();
    });

    // Go gives a SIGPIPE to an app that asks for all signals. It comes with a write, so this is in the middle of a response.
    it('that goes away while the app listens for signals', async () => {
      const gone = await startSlowCollector({ after: 1 });
      const running = run(await program(), ['signals'], at(gone.port));
      await waitFor(() => gone.told.filter(({ phase }) => phase === 'body').length > 1, { intervalMs: 5 });
      gone.close();
      const { stdout, ended } = await running;
      assert.deepEqual([stdout, ended], ['end\n', 'exit code 0']);
    });

    it('that never answers, and two goroutines that end the app', async () => {
      const slow = await startSlowCollector();
      for (const [how, code] of [['at_once', 0], ['first', 3]]) {
        const { stdout, stderr, ended } = await run(await program(), [how], at(slow.port));
        assert.deepEqual([stdout, stderr, ended], ['', '', `exit code ${code}`], how);
      }
      slow.close();
    });

    it('that is something else', async () => {
      const { stdout, ended } = await run(await program(), ['quick'], at(new URL(origin.url).port));
      assert.deepEqual([stdout, ended], ['end\n', 'exit code 0']);
    });
  });

  describe('that the go command builds', () => {
    const urls = ({ calls }) => calls.filter(({ source }) => source !== 'inbound').map(caseOf);

    it('and runs', async () => {
      const command = ['go', 'run', '.', 'get', 'child'];
      const [plain, { calls, ...seen }] = [await run(real, command.slice(1)), await under(command)];
      assert.deepEqual(seen, plain);
      assert.deepEqual(urls({ calls }), ['get', 'get']);
      assert.equal(calls[0].stack[0].file, 'main.go');
    });

    it('as the user wants it', async () => {
      const own = path.join(dir, 'own.json');
      const extra = path.join(dir, 'extra.go');
      fs.writeFileSync(extra, 'package main\n\nfunc init() { println("from an overlay") }\n');
      fs.writeFileSync(own, JSON.stringify({ Replace: { [path.join(APP, 'extra.go')]: extra } }));
      const ways = {
        'another folder': [['run', '-C', APP, '.', 'get'], {}, dir],
        'no folders in paths': [['run', '-trimpath', '.', 'get'], {}, APP],
        'an overlay': [['run', '-overlay', own, '.', 'get'], {}, APP],
        'an overlay in GOFLAGS': [['run', '.', 'get'], { GOFLAGS: `-overlay=${own}` }, APP],
      };
      for (const [name, [args, more, cwd]] of Object.entries(ways)) {
        const [plain, { calls, ...seen }] = [await run(real, args, { cwd, more }), await under(['go', ...args], { cwd, more })];
        assert.deepEqual(seen, plain, name);
        assert.equal(plain.stderr.includes('from an overlay'), name.includes('overlay'));
        assert.deepEqual(urls({ calls }), ['get'], name);
        assert.match(calls[0].stack[0].file, /main\.go$/, name);
        assert.equal(calls[0].stack[0].line, SOURCE.findIndex((line) => line.includes('{"get", ')) + 1, name);
      }
    });

    it('with an error of its own', async () => {
      const file = path.join(dir, 'broken.go');
      fs.writeFileSync(file, 'package main\n\nfunc main() { nothing() }\n');
      const [plain, { calls, ...seen }] = [await run(real, ['run', file]), await under(['go', 'run', file])];
      assert.deepEqual(seen, plain);
      assert.match(plain.stderr, /undefined: nothing/);
      assert.equal(calls.length, 0);
    });

    it('only for this machine, and only if nothing else changes the build', async () => {
      const args = async (list, more) => (await run(process.execPath, [path.join(ROOT, 'dist', 'go-overlay.js'), real, ...list], { more })).stdout;
      assert.match(await args(['build', '.']), /^build\0-overlay=.*\.json\0\.\0netbridge\0$/);
      const other = process.arch === 'arm64' ? 'amd64' : 'arm64';
      assert.equal(await args(['build', '.'], { GOARCH: other }), '');
      assert.equal(await args(['build', '-toolexec=time', '.']), '');
      assert.equal(await args(['build', '-buildmode', 'c-shared', '.']), '');
      assert.equal(await args(['build', '-cover', '-coverpkg=all', '.']), '');
      assert.equal(await args(['build', '-cover', '-coverpkg', './...,net/http', '.']), '');
      assert.match(await args(['build', '-cover', '-coverpkg=./...,example.com/shop/unit', '.']), /-overlay=/);
      // Those are for the app.
      assert.match(await args(['run', '-v', '.', '-toolexec=time']), /-overlay=/);
    });

    // go.mod can ask for a newer Go, which is put into the module cache then. Go lets nobody replace a file in there.
    it('by a toolchain that it has downloaded', async () => {
      const cache = path.join(CACHE, 'mod');
      const GOROOT = path.join(cache, 'golang.org', `toolchain@v0.0.1-go1.${go.minor}.test`);
      fs.rmSync(GOROOT, { recursive: true, force: true });
      fs.mkdirSync(GOROOT, { recursive: true });
      for (const name of fs.readdirSync(go.root)) fs.symlinkSync(path.join(go.root, name), path.join(GOROOT, name));
      const more = { GOROOT, GOMODCACHE: cache };
      for (const args of [['run', './roots'], ['run', '-trimpath', './roots']]) {
        const [plain, { calls, ...seen }] = [await run(real, args, { more }), await under(['go', ...args], { more })];
        assert.equal(plain.ended, 'exit code 0', plain.stderr);
        assert.ok(plain.stdout.includes(GOROOT));
        assert.deepEqual(seen, plain);
        assert.deepEqual(urls({ calls }), ['roots']);
        assert.equal(calls[0].stack[0].file, 'roots/main.go');
      }
    });

    it('from a module that has the name of our package', async () => {
      const cwd = path.join(dir, 'debug');
      fs.mkdirSync(path.join(cwd, 'cmd'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'go.mod'), 'module debug\n\ngo 1.22\n');
      fs.writeFileSync(path.join(cwd, 'debug.go'), 'package debug\n\nconst Name = "mine"\n');
      fs.writeFileSync(path.join(cwd, 'cmd', 'main.go'), 'package main\n\nimport (\n\t"debug"\n\t"net/http"\n\t"os"\n)\n\nfunc main() {\n\t_, err := http.Get(os.Getenv("ORIGIN") + "/json?case=debug")\n\tprintln(debug.Name, err == nil)\n}\n');
      const [plain, { calls, ...seen }] = [await run(real, ['run', './cmd'], { cwd }), await under(['go', 'run', './cmd'], { cwd })];
      assert.deepEqual(seen, plain);
      // Go 1.22 takes no module of that name at all.
      const isAllowed = go.minor > 22;
      assert.equal(plain.stderr === 'mine true\n', isAllowed, plain.stderr);
      assert.deepEqual(urls({ calls }), isAllowed ? ['debug'] : []);
    });

    describe('for the first time', () => {
      /** A go that can do everything but build. */
      const broken = (name, script) => {
        const bin = path.join(dir, name);
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'go'), `#!/bin/sh\nif [ "$1" = build ]; then\n${script}\nfi\nexec '${real}' "$@"\n`, { mode: 0o755 });
        return { bin, cache: path.join(bin, 'cache'), more: { ...inFront, PATH: `${bin}:${env.PATH}`, XDG_CACHE_HOME: path.join(bin, 'cache') } };
      };

      it('and tries again unless the files are at fault', async () => {
        const line = '/go/src/net/http/roundtrip.go:33:2: undefined: nbBegin';
        const TEXTS = {
          full: ['# net/http\ncompile: writing output: write $WORK/b001/_pkg_.a: no space left on device', 0],
          killed: ['# net/http\n/go/pkg/tool/compile: signal: killed', 0],
          offline: ['../netbridge/go/modules/x/grpc/status.go:35:2: module lookup disabled by GOPROXY=off', 0],
          wrong: [`# net/http\n${line}`, 1],
        };
        for (const [name, [text, count]] of Object.entries(TEXTS)) {
          const { cache, more } = broken(`fails-${name}`, `cat >&2 <<'END'\n${text}\nEND\nexit 1`);
          await run(OURS, ['build', '.'], { more });
          const marks = fs.readdirSync(path.join(cache, 'netbridge', 'go')).filter((file) => /\.(fails|works)$/.test(file));
          assert.equal(marks.length, count, `${name}: ${marks}`);
        }
      });

      it('and leaves nothing running when it is stopped', async () => {
        for (const signal of ['SIGTERM', 'SIGINT']) {
          const { bin, more } = broken(`stopped-${signal}`, 'sleep 60 &\necho $! > "$0.pid"\nwait\nexit 1');
          const child = spawn(OURS, ['build', '.'], { cwd: APP, env: { ...env, ...more }, stdio: 'ignore' });
          const ended = new Promise((resolve) => child.on('close', (code, by) => resolve(by ?? code)));
          const pid = Number(await waitFor(() => fs.readFileSync(path.join(bin, 'go.pid'), 'utf8').trim()));
          child.kill(signal);
          assert.equal(await ended, signal);
          const isGone = () => {
            try {
              process.kill(pid, 0);
              // One that nobody waits for is still there, but does nothing.
              return process.platform === 'linux' && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
            } catch {
              return true;
            }
          };
          await waitFor(isGone, { timeoutMs: 3000, label: `the end of what ${signal} stopped` });
        }
      });

      it('twice at once', async () => {
        const more = { ...inFront, XDG_CACHE_HOME: path.join(dir, 'twice') };
        const args = [path.join(ROOT, 'dist', 'go-overlay.js'), real, 'build', '.'];
        const [one, two] = await Promise.all([1, 2].map(() => run(process.execPath, args, { more })));
        assert.match(one.stdout, /-overlay=/, one.stderr);
        assert.deepEqual(two, one);
        const folder = path.join(more.XDG_CACHE_HOME, 'netbridge', 'go');
        // A file that isn't whole is written again.
        const file = /-overlay=([^\0]+)/.exec(one.stdout)[1];
        const [any] = Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).Replace);
        for (const name of [file, any]) fs.truncateSync(name, 10);
        assert.deepEqual(await run(process.execPath, args, { more }), one);
        assert.ok([file, any].every((name) => fs.statSync(name).size > 10));
        assert.deepEqual(fs.readdirSync(folder).filter((name) => /\.\d+$/.test(name)), []);
      });
    });

    it('as ever once netbridge is gone', async () => {
      const files = await Promise.all(['one', 'two', 'three'].map((name, i) => build(name, './ends', i === 1 ? { by: OURS, more: inFront } : {})));
      const [one, two, three] = files.map((file) => fs.readFileSync(file));
      assert.ok(one.equals(three));
      assert.ok(!one.includes('NETBRIDGE_PORT') && two.includes('NETBRIDGE_PORT'));
      assert.deepEqual(fs.readdirSync(APP).sort(), ['ends', 'go.mod', 'main.go', 'mocks', 'roots', 'shop', 'unit']);
    });

    it('for its tests', async () => {
      // Before Go 1.24 there are no calls without that, see argumentsFor().
      const command = ['go', 'test', ...(go.minor < 24 ? ['-vet=off'] : []), './unit'];
      const resultOf = ({ stdout, stderr, ended }) => ({ stdout: stdout.replace(/\(cached\)|[\d.]+s$/gm, 'TIME'), stderr, ended });
      const plain = resultOf(await run(real, command.slice(1)));
      assert.equal(plain.ended, 'exit code 0', plain.stdout + plain.stderr);
      const first = await under(command);
      // Go would take the result of the last run otherwise.
      const second = await under(command);
      for (const one of [first, second]) assert.deepEqual(resultOf(one), plain);
      for (const one of [first, second]) assert.deepEqual(urls(one), ['test', 'server']);
      assert.equal(first.calls[0].stack[0].file, 'unit/unit_test.go');
      if (go.minor < 24) {
        const vetted = await under(['go', 'test', './unit']);
        assert.deepEqual([resultOf(vetted), vetted.calls.length], [plain, 0]);
      }
    });
  });

  describe('that uses gRPC', { skip: grpcSkip }, () => {
    let calls;
    const SERVICE = '/grpc.testing.TestService';
    const told = ({ source, method, url, reqBody, status, grpc, resBody, cancelled, error }) =>
      [source, method, new URL(url).pathname.replace(SERVICE, ''), reqBody, '>', status, grpc?.code, grpc?.message, resBody, cancelled && 'cancelled', error].filter((one) => one || one === 0).join(' ');

    it('sees nothing of netbridge', async () => {
      const { plain, ours } = await both('grpc', '.', GRPC_APP);
      const [as, seen] = [await run(plain, [], { cwd: GRPC_APP }), await under([ours], { cwd: GRPC_APP, more: { NETBRIDGE_DEBUG: '1' } })];
      calls = seen.calls;
      delete seen.calls;
      assert.deepEqual(seen, as);
      assert.equal(as.ended, 'exit code 0');
    });

    it('has each call in the list, with its messages', () => {
      const refused = /^grpc POST \/UnaryCall (\{\} )?> 14 connection error: .*connection refused" connection error: .*connection refused"$/;
      const WANTED = [
        'grpc POST /UnaryCall {"payload":{"body":"aGVsbG8="}} > 200 0 {"payload":{"body":"aGVsbG8="},"username":"ada"}',
        'grpc POST /UnaryCall {"response_size":5} > 200 5 no such size: ü',
        // The server has a timer for the deadline too, and can be the first to give up.
        /^grpc POST \/UnaryCall \{"response_size":6\} > 4 (context deadline exceeded|stream terminated by RST_STREAM with error code: CANCEL) \1$/,
        'grpc POST /StreamingOutputCall {"response_parameters":[{"size":1},{"size":2}]} > 200 0 [{"payload":{"body":"MA=="}},{"payload":{"body":"MQ=="}}]',
        'grpc POST /StreamingInputCall [{"payload":{"body":"YWJj"}},{"payload":{"body":"ZGU="}}] > 200 0 {"aggregated_payload_size":5}',
        /^grpc POST \/StreamingOutputCall \{"response_parameters":\[\{\},\{\},\{\}\]\} > 200 1 context canceled \[.*\] cancelled$/,
        /^grpc POST \/StreamingInputCall \[\{"payload":\{"body":"Zg=="\}\}\] > (1 grpc: the client connection is closing grpc: the client connection|14 transport is closing transport) is closing$/,
        refused,
        ...Array(2).fill('http POST /h2c ab > 201 HTTP/2.0 ab'),
      ];
      const found = calls.filter(({ source, url }) => source !== 'inbound' && !url.includes('/json')).map(told);
      assert.equal(found.length, WANTED.length, found.join('\n'));
      for (const [i, wanted] of WANTED.entries()) {
        if (wanted instanceof RegExp) assert.match(found[i], wanted);
        else assert.equal(found[i], wanted);
      }
      const [first, second] = calls.filter(({ source }) => source === 'grpc');
      assert.deepEqual([first.reqHeaders['x-user'], first.reqHeaders['x-raw-bin'], first.resHeaders['x-server'], second.resTrailers['x-took']].map(String), ['ada', 'AP8=', 'one', '3ms']);
    });

    it('has their lines and the requests they belong to', () => {
      const source = fs.readFileSync(path.join(GRPC_APP, 'main.go'), 'utf8').split('\n');
      for (const { stack } of calls.filter((call) => call.source === 'grpc')) {
        assert.equal(stack[0].file, 'main.go');
        assert.match(source[stack[0].line - 1], /UnaryCall\(|StreamingOutputCall\(|StreamingInputCall\(/);
      }
      const parents = calls.filter(({ url }) => url.includes('/json')).map(({ url, parentId }) => [caseOf({ url }), new URL(calls.find(({ id }) => id === parentId).url).pathname.replace(SERVICE, '')]);
      assert.deepEqual(parents, [
        ['from_grpc', '/UnaryCall'], ['from_stream', '/StreamingOutputCall'], ['from_stream', '/StreamingOutputCall'], ['from_h2c', '/h2c'], ['from_h2c', '/h2c'],
      ]);
    });

    it('from a vendor folder, or in a workspace', async () => {
      const files = fs.readdirSync(GRPC_APP).filter((name) => /^(main\.go|go\.(mod|sum))$/.test(name));
      const more = given ? {} : { GOPROXY: 'off' };
      for (const [name, prepare, GOWORK] of [['vendored', ['mod', 'vendor'], 'off'], ['workspace', ['work', 'init', '.'], '']]) {
        const cwd = path.join(dir, name);
        fs.mkdirSync(cwd);
        for (const file of files) fs.copyFileSync(path.join(GRPC_APP, file), path.join(cwd, file));
        const prepared = await run(real, prepare, { cwd, more: { ...more, GOWORK } });
        assert.equal(prepared.ended, 'exit code 0', prepared.stderr);
        const before = fs.readdirSync(cwd);
        const seen = await under(['go', 'run', '.'], { cwd, more: { ...more, GOWORK } });
        assert.equal(seen.ended, 'exit code 0', seen.stderr);
        assert.equal(seen.calls.filter(({ source }) => source === 'grpc').length, 8, name);
        assert.deepEqual(fs.readdirSync(cwd), before);
      }
    });
  });

  // One that a guide of the framework would have, started as people do.
  describe('with a framework', { skip: webSkip }, () => {
    const NAMES = ['gin', 'echo', 'chi', 'fiber'];
    /** Dates, and nothing else, are others each time. */
    const answerOf = async (url) => {
      const response = await fetch(url);
      const { date, ...headers } = Object.fromEntries(response.headers);
      return { status: response.status, headers, body: await response.text() };
    };
    const isUp = (url) => waitFor(() => fetch(url), { timeoutMs: 150_000, intervalMs: 200, label: url });
    const start = (command, cwd, port) => runCli({ args: ['--keep-open'], command, cwd, env: { ...env, PORT: String(port) }, detached: true });

    /** Everything that has to hold for an app. `edit` changes a file, for a command that builds the app again. */
    async function check({ name, command, cwd, file, edit }) {
      const port = await freePort();
      const url = `http://127.0.0.1:${port}/page/7`;
      const lineOf = (text) => fs.readFileSync(file, 'utf8').split('\n').findIndex((line) => line.includes(text)) + 1;
      const nb = await start(command, cwd, port);
      try {
        await isUp(`http://127.0.0.1:${port}/nowhere`);
        const answer = await answerOf(url);
        assert.deepEqual([answer.status, answer.headers['x-shop'], JSON.parse(answer.body).second], [200, '7', '{"route":"json","ok":true}'], nb.output);

        const list = await nb.waitForRequests((all) => all.length === 3 && all.every(settled), `the calls of ${name}`);
        const inbound = list.find(({ source }) => source === 'inbound');
        assert.deepEqual([inbound.url, inbound.status], [url, 200]);
        const calls = list.filter(({ source }) => source !== 'inbound');
        assert.deepEqual(calls.map(({ parentId }) => parentId), [inbound.id, inbound.id]);
        // No call goes anywhere else.
        assert.ok(calls.every((call) => call.url.startsWith(origin.url)));
        const linesOf = (call) => call.stack.map((line) => [line.file, line.line]);
        for (const [i, which] of ['first', 'second'].entries()) {
          assert.deepEqual(linesOf(calls[i])[1], ['main.go', lineOf(`call=${which}`)]);
          assert.match(linesOf(calls[i])[0][0], /backend\/backend\.go$/);
        }

        const rule = { url: 'call=first', response: { status: 200, body: 'mocked' } };
        const added = await fetch(`${nb.base}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rule) });
        assert.ok(added.ok, await added.text());
        // The collector may answer that a moment before it tells the app.
        await waitFor(async () => JSON.parse((await answerOf(url)).body).first === 'mocked', { timeoutMs: 5000, label: `the mock for ${name}` });

        if (edit) {
          fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8')));
          await waitFor(async () => /ok/.test(JSON.parse((await answerOf(url)).body).first), { timeoutMs: 100_000, label: `the new ${name}` });
          const after = await nb.waitForRequests((all) => all.some((call) => call.url.includes('call=edited')));
          assert.deepEqual(linesOf(after.find((call) => call.url.includes('call=edited')))[1], ['main.go', lineOf('call=edited')]);
        }
        return answer;
      } finally {
        process.kill(-nb.child.pid, 'SIGINT');
        await waitFor(() => /the command ended/.test(nb.output) || nb.child.exitCode !== null, { label: `the end of ${name}` });
        await waitFor(() => fetch(url).then(() => false, () => true), { label: `the port of ${name}` });
        await nb.stop();
      }
    }

    const copied = (name) => {
      const folder = path.join(dir, name);
      fs.cpSync(WEB_APPS, folder, { recursive: true });
      return folder;
    };

    for (const name of NAMES) {
      it(`${name}, by go run`, async () => {
        const cwd = path.join(WEB_APPS, name);
        const answer = await check({ name, command: ['go', 'run', '.'], cwd, file: path.join(cwd, 'main.go') });
        const port = await freePort();
        const file = await build(`web-${name}`, `./${name}`, { cwd: WEB_APPS });
        const child = spawn(file, { env: { ...env, PORT: String(port) }, stdio: 'ignore' });
        await isUp(`http://127.0.0.1:${port}/nowhere`);
        assert.deepEqual(answer, await answerOf(`http://127.0.0.1:${port}/page/7`));
        child.kill();
      });

      it(`${name}, by air`, { skip: !air && 'not installed' }, async () => {
        const cwd = path.join(copied(`air-${name}`), name);
        const edit = (text) => text.replace('call=first', 'call=edited').replace('\nfunc main', '\n// A new line.\nfunc main');
        await check({ name, command: [air], cwd, file: path.join(cwd, 'main.go'), edit });
      });
    }

    it('is told of its client, whose calls are not in the list', async () => {
      const { calls, ...run } = await under(['go', 'run', './client'], { cwd: WEB_APPS, look: async (nb) => assert.deepEqual(await nb.unseen(), ["fasthttp's client"]) });
      assert.deepEqual(run, { stdout: '200 {"route":"json","ok":true} <nil>\n'.repeat(2) + '{"route":"json","ok":true}\n', stderr: '', ended: 'exit code 0' });
      assert.deepEqual(calls.map(({ url }) => url), [`${origin.url}/json?call=third`]);
    });
  });

  // Every function fails in turn. The app has to go on as if nothing were there.
  it('goes on when a part of the agent fails', async () => {
    const copy = path.join(dir, 'dist');
    fs.mkdirSync(copy);
    fs.copyFileSync(path.join(ROOT, 'dist', 'go-overlay.js'), path.join(copy, 'go-overlay.js'));
    fs.cpSync(path.join(ROOT, 'dist', 'agents', 'go'), path.join(copy, 'agents', 'go'), { recursive: true });
    const names = [];
    const agent = path.join(copy, 'agents', 'go');
    // These are called by one that has a guard, or do nothing that could fail.
    const EXCEPT = /^(Quiet|trouble|release|Action|Delay|Path|Host|Token|Refused|Error|Unwrap)$/;
    const strike = (file, call, needsGuard) => {
      const text = fs.readFileSync(path.join(agent, file), 'utf8');
      const changed = text.replace(/^(func (?:\([^)]*\) )?(\w+)\(.*\{\n)((?:.*\n)*?)(?=^\}$)/gm, (all, head, name, body) => {
        const guard = /^\tdefer (?:netbridge\.)?Quiet\(\)\n|^\tdefer func\(\) \{\n(?:\t\t.*\n)*\t\}\(\)\n/m.exec(body);
        if (EXCEPT.test(name) || (needsGuard && !guard)) return all;
        names.push(name);
        const at = guard ? guard.index + guard[0].length : 0;
        return `${head}${body.slice(0, at)}\t${call}("${name}")\n${body.slice(at)}`;
      });
      fs.writeFileSync(path.join(agent, file), changed);
    };
    for (const name of ['call', 'link', 'lines', 'rules']) strike(`netbridge/${name}.go`, 'Strike', false);
    strike('netbridge/start.go', 'Strike', true);
    strike('http/netbridge.go', 'netbridge.Strike', true);
    fs.appendFileSync(path.join(agent, 'netbridge', 'start.go'), '\nvar struck = os.Getenv("STRIKE")\n\nfunc Strike(name string) {\n\tif struck == name {\n\t\tpanic("struck")\n\t}\n}\n');
    const file = await build('struck', '.', { by: path.join(agent, 'bin', 'go'), more: inFront });
    assert.ok(fs.readFileSync(file).includes('struck'), 'the agent with strikes is not in there');
    assert.ok(names.length > 50, `${names.length} functions`);

    const cases = ['post', 'stream_up', 'gzip', 'byte_by_byte', 'moved', 'given_up', 'http2', 'server', 'panics'];
    const plain = await run((await both('app', '.')).plain, cases);
    const collector = await startSlowCollector({ after: 1 });
    const left = [...new Set(names)];
    const wrong = [];
    const work = async () => {
      for (let name; (name = left.pop()); ) {
        const seen = await run(file, cases, { more: { STRIKE: name, NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' } });
        if (JSON.stringify(seen) !== JSON.stringify(plain)) wrong.push({ name, ...seen });
      }
    };
    await Promise.all([work(), work(), work()]);
    collector.close();
    assert.deepEqual(wrong, []);
  });
});
