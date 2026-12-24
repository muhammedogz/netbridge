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
import os from 'os';
import path from 'path';
import { FIXTURES, ROOT, runCli, settled, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const given = process.env.NETBRIDGE_TEST_GO;
const APP = path.join(FIXTURES, 'go');
const GRPC_APP = path.join(FIXTURES, 'go-grpc');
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
const SOURCE = fs.readFileSync(path.join(APP, 'main.go'), 'utf8').split('\n');

/** Text without the ports, which are others each time. */
const same = (text) => text.replace(/127\.0\.0\.1:\d+/g, 'HOST');

describe('an app in Go', { skip: !go && !given && 'not installed, or too old' }, () => {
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

  /** Run a command under netbridge, with the calls it has in the end. */
  async function under(command, { more = {}, cwd = APP, options = [], timeoutMs = 100_000 } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: { ...env, ...more }, cwd });
    try {
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(nb.printed.stderr), { timeoutMs, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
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
        'slow for the client | Post "ORIGIN/echo?slow": context deadline exceeded (Client.Timeout exceeded while awaiting headers) false true true 1',
        'slow for the transport | Post "ORIGIN/echo?slow": net/http: timeout awaiting response headers false true true 1',
        'slow answer | 200 OK  late <nil> http://shop.test/slow true 3',
        'not mocked | 200 OK  {"echoed":"x"} <nil> ORIGIN/echo?real true 0',
        'own true <nil>',
      ]);
      assert.equal(ended, 'exit code 0');
      assert.deepEqual(
        calls.map(({ mockAction, status, reqBody, error }) => [mockAction, status, reqBody || undefined, error].filter((one) => one !== undefined).join(' ')),
        [
          'response 201 two shoes', 'response 201 two shoes', 'response 303', 'response 200',
          'fail x dial tcp: connect: connection refused (no shoes today)', 'delay 200 x',
          'delay x context deadline exceeded', 'delay x net/http: timeout awaiting response headers', 'response 200', '200 x',
        ]
      );
    });
  });

  describe('at its end', { concurrency: 2 }, () => {
    for (const how of ['returns', 'exit', 'fatal', 'panics', 'in_a_goroutine', 'killed']) {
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
    const at = (port) => ({ more: { NETBRIDGE_PORT: String(port), NETBRIDGE_TOKEN: 'x', NETBRIDGE_QUIET: '1' } });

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
      // Those are for the app.
      assert.match(await args(['run', '-v', '.', '-toolexec=time']), /-overlay=/);
    });

    it('as ever once netbridge is gone', async () => {
      const files = await Promise.all(['one', 'two', 'three'].map((name, i) => build(name, './ends', i === 1 ? { by: OURS, more: inFront } : {})));
      const [one, two, three] = files.map((file) => fs.readFileSync(file));
      assert.ok(one.equals(three));
      assert.ok(!one.includes('NETBRIDGE_PORT') && two.includes('NETBRIDGE_PORT'));
      assert.deepEqual(fs.readdirSync(APP).sort(), ['ends', 'go.mod', 'main.go', 'mocks', 'shop', 'unit']);
    });

    it('for its tests', async () => {
      const command = ['go', 'test', './unit'];
      const first = await under(command);
      assert.match(first.stdout, /^ok /, first.stdout + first.stderr);
      // Go would take the result of the last run otherwise.
      const second = await under(command);
      assert.match(second.stdout, /^ok /);
      for (const one of [first, second]) assert.deepEqual(urls(one), ['test', 'server']);
      assert.equal(first.calls[0].stack[0].file, 'unit/unit_test.go');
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
        const seen = await run(file, cases, { more: { STRIKE: name, NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x', NETBRIDGE_QUIET: '1' } });
        if (JSON.stringify(seen) !== JSON.stringify(plain)) wrong.push({ name, ...seen });
      }
    };
    await Promise.all([work(), work(), work()]);
    collector.close();
    assert.deepEqual(wrong, []);
  });
});
