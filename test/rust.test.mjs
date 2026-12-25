/**
 * Rust apps. They must not notice netbridge, their calls have to be in the list,
 * each under the request it was made for, and what cargo builds without
 * netbridge has to stay as it is. The apps for that are built here, with the
 * cargo on the PATH: `new` on hyper 1, and `old` on hyper 0.14. Without cargo,
 * or without the crates from crates.io, the tests are left out, unless
 * NETBRIDGE_TEST_RUST names the apps to test, see ci.yml. In CI they have jobs
 * of their own, and are left out in all others.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { grpcCodeName } = require('../dist/grpc.js');
const { rustEnv, rustWrapper } = require('../dist/rust.js');
const { PATCHES, patchCrate } = require('../dist/rust-patches.js');
const given = process.env.NETBRIDGE_TEST_RUST;
const APPS = path.join(FIXTURES, 'rust');
/** They stay for the next time: a build from nothing takes minutes. */
const TARGETS = path.join(ROOT, 'node_modules', '.cache', 'netbridge', 'rust');

/** Why there are no tests, if there are none. */
let missing = !rustWrapper(path.join(ROOT, 'dist')) && 'netbridge has no agent for Rust here';
if (!missing && !given) {
  if (process.env.CI) missing = 'another job in CI does this';
  else if (spawnSync('cargo', ['-V']).status !== 0) missing = 'there is no cargo';
}

/** Older ones build without netbridge, as they don't tell `cargo install` apart from the rest. */
const isOldCargo = !missing && Number(/^cargo 1\.(\d+)/.exec(spawnSync('cargo', ['-V'], { encoding: 'utf8' }).stdout)?.[1]) < 79;

/** Run a command to its end. */
async function run(command, { cwd, env, input } = {}) {
  const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  const said = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (said[name] += text));
  const [code, signal] = await new Promise((resolve, reject) => child.on('close', (...how) => resolve(how)).on('error', reject));
  return { ...said, ended: signal ?? `exit code ${code}` };
}

/** Text without what is different each time. */
const same = (text) => text.replace(/^(thread '.*?') \(\d+\)( panicked)/gm, '$1$2');

const hashOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The names of all files of a project, with what is in them. */
const contentOf = (folder) => Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => {
  const file = path.join(one.parentPath ?? one.path, one.name);
  return [path.relative(folder, file), hashOf(file)];
}));

for (const app of (given ?? 'new,old').split(',')) {
  describe(`an app in Rust, built with the ${app} crates`, { skip: missing || (isOldCargo && 'netbridge needs Rust 1.79') }, () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-rust-')));
    const project = path.join(APPS, app);
    const target = path.join(TARGETS, app);
    const built = path.join(target, 'debug', 'shop');
    /** The same app as it is built without netbridge and with it, and with one that can be told to fail. */
    const [plain, ours, faulty] = ['plain', 'ours', 'faulty'].map((name) => path.join(dir, name, 'shop'));
    let origin;
    let content;

    const write = (name, text) => {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      return file;
    };
    const writeRules = (name, rules) => write(name, JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));
    const envOf = (env) => ({ ORIGIN: origin.url, CARGO_TARGET_DIR: target, CARGO_TERM_COLOR: 'never', NETBRIDGE_DEBUG: '1', RUST_BACKTRACE: '0', ...env });

    async function alone(args, { env, command = [plain, ...args], cwd = project } = {}) {
      const { stdout, stderr, ended } = await run(command, { cwd, env: envOf(env) });
      return { stdout, stderr: same(stderr), ended };
    }

    /** The same under netbridge, with the calls it has in the end. `look` gets it before it stops. */
    async function under(args, { env, command = [ours, ...args], options = [], cli, cwd = project, timeoutMs = 100_000, look } = {}) {
      const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd, cli });
      try {
        const { printed } = nb;
        const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
        await waitFor(() => end.test(printed.stderr), { timeoutMs, label: `the end of the command\n${nb.output}` });
        const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
        await look?.(nb);
        const stderr = printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
        return { stdout: printed.stdout, stderr: same(stderr), ended: end.exec(printed.stderr)[1], calls };
      } finally {
        await nb.stop();
      }
    }

    const BUILD = ['cargo', 'build', '--locked'];
    const keep = (file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(built, file);
    };

    before(async () => {
      origin = await startOrigin();
      content = contentOf(project);
      const first = await alone([], { command: BUILD });
      assert.equal(first.ended, 'exit code 0', first.stderr);
      keep(plain);
      const second = await under([], { command: BUILD, timeoutMs: 900_000 });
      assert.equal(second.ended, 'exit code 0', second.stderr);
      assert.doesNotMatch(second.stderr, /^\[netbridge\]|^(warning|error)/m);
      keep(ours);
    }, { timeout: 1_800_000 });
    after(async () => {
      await origin?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const pathOf = (call) => new URL(call.url).pathname;
    const caseOf = ({ url, reqHeaders }) => reqHeaders['x-case'] ?? new URL(url).searchParams.get('case') ?? '';
    const told = ({ method, url, reqBody, status, grpc, resBody, cancelled, error }) => {
      const how = /refused/i.test(error) ? 'refused' : error;
      const said = grpc ? [status, grpcCodeName(grpc.code), grpc.message] : [status];
      return [method, new URL(url).pathname, reqBody, '>', ...said, resBody?.replace(/^(x+|b+)$/, (all) => all[0]), cancelled && 'cancelled', how].filter(Boolean).join(' ');
    };

    /** Run these cases with and without netbridge, and compare. Resolves with the calls. */
    async function compared(...names) {
      const [wanted, { calls, ...found }] = await Promise.all([alone(['cases', ...names]), under(['cases', ...names])]);
      assert.deepEqual(found, wanted);
      assert.equal(wanted.ended, 'exit code 0');
      return { calls, names: wanted.stdout.trim().split('\n').map((line) => line.split(' ')[0]), seen: wanted.stdout };
    }

    const JSON_ = 'GET /json > 200 {"route":"json","ok":true}';
    const echo = (body, method = 'POST') => `${method} /echo ${body} > 200 ${JSON.stringify({ echoed: body })}`;
    const CALLS = {
      Get: [JSON_],
      Post: [echo('one ü')],
      Form: [echo('a=b+c')],
      Upload: [echo('one two', 'PUT')],
      Head: ['HEAD /json > 200'],
      Gzip: ['GET /gzip > 200 {"route":"gzip","compressed":true}'],
      NotFound: [/^GET \/nowhere > 404( cancelled)?$/],
      // Few read what came along with the first answer.
      Redirect: [/^GET \/moved > 302( it is somewhere else| cancelled)$/, JSON_],
      NoRedirect: ['GET /moved > 302 it is somewhere else'],
      Refused: ['GET / > refused'],
      TooSlow: [/^GET \/slow > 200 x( cancelled| timeout: global)$/],
      Cancelled: ['GET /slow-ish > given up before there was a response'],
      GivenUp: ['GET /slow > 200 x cancelled'],
      StatusOnly: [/^GET \/big > 200( b)? cancelled$/],
      ClosedByTheServer: [/^GET \/boom > (.*(connection closed before message completed|Connection reset by peer).*|(protocol|io): .*|Peer disconnected.*)$/],
      AtTheSameTime: [JSON_, JSON_, JSON_],
      Spawned: [JSON_],
      Password: ['GET /private > 200 {"route":"private"}'],
      Big: ['GET /big > 200 b'],
      BadUrl: [],
      InAThread: [JSON_],
      Reused: [JSON_, echo('again')],
      Direct: [echo('one ü')],
      DirectHttp2: ['POST /echo one ü > 200 one ü'],
      Http2: ['POST /echo one ü > 200 one ü'],
    };

    describe('under netbridge', { concurrency: 3 }, () => {
    describe('that calls others in many ways', () => {
      let calls;
      let names;
      before(async () => {
        ({ calls, names } = await compared('rq*', 'rb*', 'ur*', 'hy*'));
      });

      it('has each call in the list', () => {
        for (const name of names) {
          const found = calls.filter((call) => caseOf(call) === name && call.source !== 'inbound').map(told);
          const lacking = CALLS[name.slice(2)].filter((one) => {
            const i = one instanceof RegExp ? found.findIndex((text) => one.test(text)) : found.indexOf(one);
            if (i >= 0) found.splice(i, 1);
            return i < 0;
          });
          assert.deepEqual({ lacking, others: found }, { lacking: [], others: [] }, name);
        }
        assert.deepEqual([...new Set(names.map((name) => name.slice(0, 2)))].sort(), app === 'new' ? ['hy', 'rb', 'rq', 'ur'] : ['hy', 'rb', 'rq']);
        assert.ok(names.length >= 25);
      });

      it('has the line that each call was made from', () => {
        const all = calls.filter((call) => call.source !== 'inbound');
        for (const call of all) {
          const [line] = call.stack;
          const name = caseOf(call);
          assert.ok(line, `${call.url} is from nowhere`);
          const source = fs.readFileSync(path.resolve(project, line.file), 'utf8').split('\n');
          const start = source.findIndex((text) => text.includes(`fn ${name}(`)) + 1;
          const end = source.findIndex((text, i) => i >= start && /^ {0,4}\}/.test(text)) + 1;
          assert.ok(start > 0 && line.line > start && line.line < end, `${call.url} is from ${line.file}:${line.line}, and ${name} from ${start} to ${end}`);
        }
      });

      it('has the headers that go out by themselves', () => {
        const { reqHeaders } = calls.find((call) => caseOf(call) === 'rqGet');
        assert.deepEqual(reqHeaders, { 'x-of': 'the app', accept: '*/*', 'accept-encoding': 'gzip', host: new URL(origin.url).host });
        if (app === 'new') assert.equal(calls.find((call) => caseOf(call) === 'urGet').reqHeaders['x-of'], 'the app');
      });

      it('knows which calls went over HTTP/2', () => {
        for (const call of calls) if (call.source !== 'inbound' && call.status) assert.equal(call.http2 ?? false, /Http2$/.test(caseOf(call)), caseOf(call));
      });
    });

    it('has the calls of its server under the requests they were made for', async () => {
      const { calls, names } = await compared('server*');
      /** How many calls it makes, if not one. */
      const counts = { serverNone: 0, serverMissing: 0, serverTwo: 2, serverJoined: 2, serverStream: 2 };
      assert.ok(names.length >= 11);
      for (const name of names) {
        const requests = calls.filter((call) => call.source === 'inbound' && caseOf(call) === name);
        // One that calls nobody isn't in the list.
        assert.equal(requests.length, counts[name] === 0 ? 0 : 1, name);
        if (!requests.length) continue;
        const made = calls.filter((call) => caseOf(call) === `in-${name}`);
        assert.deepEqual(made.map((call) => call.parentId), Array(counts[name] ?? 1).fill(requests[0].id), name);
        const status = /Panics|GivenUp/.test(name) ? undefined : name === 'serverFails' ? 500 : 200;
        assert.equal(requests[0].status, status, name);
        assert.equal(requests[0].error, status ? undefined : 'closed before the response was complete', name);
        for (const call of made) assert.ok(call.stack.length, name);
      }
      const { reqHeaders, resHeaders } = calls.find((call) => call.source === 'inbound' && caseOf(call) === 'serverHeaders');
      assert.deepEqual([reqHeaders['x-of'], resHeaders['x-server']], ['the app', 'one']);
    });

    it('has its gRPC calls in the list, on both sides', async () => {
      const { calls, names } = await compared('grpc*');
      const of = (name, source) => calls.filter((call) => call.source === source && caseOf(call) === name);
      const TEXT = (text) => `{"1":"${text}"}`;
      const wanted = {
        grpcUnary: [`POST /shop.v1.Shop/Echo ${TEXT('seven')} > 200 OK ${TEXT('seven 200')}`],
        grpcNotFound: [`POST /shop.v1.Shop/Echo ${TEXT('none')} > 200 NOT_FOUND no such thing: ü`],
        grpcStreams: [`POST /shop.v1.Shop/Chat [${TEXT('one')},${TEXT('two')}] > 200 OK [${TEXT('re: one')},${TEXT('re: two')}]`],
        grpcGivenUp: [`POST /shop.v1.Shop/Chat [${TEXT('one')}] > 200 CANCELLED [${TEXT('re: one')}] cancelled`],
        grpcRefused: ['POST /shop.v1.Shop/Echo > refused'],
      };
      for (const [name, texts] of Object.entries(wanted)) assert.deepEqual(of(name, 'grpc').map(told), texts, name);
      for (const name of ['grpcTooLate', 'grpcCancelled']) assert.ok(of(name, 'grpc')[0].error, name);
      for (const name of names) {
        const [call] = of(name, 'grpc');
        assert.match(call.stack[0]?.name ?? '', new RegExp(`^${name}$`), name);
        // These call nobody.
        if (/Refused|Streams|GivenUp/.test(name)) continue;
        const [request] = of(name, 'inbound');
        const made = calls.filter((one) => caseOf(one) === `in-${name}`);
        assert.deepEqual(made.map((one) => one.parentId), [request.id], name);
      }
      assert.equal(of('grpcNotFound', 'inbound')[0].grpc.code, 5);
      assert.equal(of('grpcUnary', 'grpc')[0].resHeaders['x-server'], 'one');
    });

    it('gets the answers that mock rules have', async () => {
      const file = writeRules('mocks.json', [
        { id: 'answer', url: '*/answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: { mocked: true } } },
        { id: 'nowhere', url: 'http://nowhere.test/*', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
        { id: 'refuse-late', url: '*/refuse?late*', fail: 'ECONNREFUSED', delayMs: 1500 },
        { id: 'refuse', url: '*/refuse*', fail: 'ECONNREFUSED' },
        { id: 'late', url: '*?late*', delayMs: 1500 },
        { id: 'moved', url: '*/gone*', response: { status: 302, headers: { location: '/json?after' }, body: '' } },
      ]);
      const { stdout, stderr, ended, calls } = await under(['mocks'], { options: ['--mocks', file] });
      assert.deepEqual([stderr, ended], ['', 'exit code 0']);
      const lines = stdout.trim().split('\n');
      const names = app === 'new' ? ['rq', 'ur'] : ['rq'];
      for (const name of names) {
        const found = lines.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(3));
        const refused = found.filter((line) => line.startsWith('refuse'));
        assert.equal(refused.length, 2);
        if (name === 'rq') assert.deepEqual(found.splice(found.findIndex((line) => line.startsWith('head')), 2), ['head 418 0', 'endless Ok(418)']);
        for (const line of refused) assert.match(line, /^refuse(-late late| in time) .*refused \(ECONNREFUSED\)( connect: true)?$/, name);
        assert.deepEqual(found.filter((line) => !refused.includes(line)), [
          'answer in time 418 Some("yes") {"mocked":true}',
          'nowhere in time 200 None here',
          'late late 200 None {"echoed":"sent"}',
          'moved in time 200 None {"route":"json","ok":true}',
          'real in time 200 None {"echoed":"sent"}',
          'too-late true',
        ], name);
      }
      const mocked = calls.filter((call) => call.mocked).map((call) => [pathOf(call), call.mocked, call.mockAction, call.status, call.reqBody]);
      const wanted = [
        ['/answer', 'answer', 'response', 418, 'sent'],
        ['/items', 'nowhere', 'response', 200, 'sent'],
        ['/refuse', 'refuse', 'fail', undefined, undefined],
        ['/refuse', 'refuse-late', 'fail', undefined, undefined],
        ['/echo', 'late', 'delay', 200, 'sent'],
        ['/gone', 'moved', 'response', 302, 'sent'],
        ['/json', 'late', 'delay', undefined, undefined],
      ];
      const only = [['/answer', 'answer', 'response', 418, undefined], ['/answer', 'answer', 'response', 418, 'sent']];
      assert.deepEqual(mocked.map(String).sort(), [...names.flatMap(() => wanted), ...only].map(String).sort());
    });

    it('is told of clients whose calls are not in the list', { skip: app !== 'old' && 'only the older app has them' }, async () => {
      const wanted = await alone(['unseen']);
      const { calls, ...found } = await under(['unseen'], { look: async (nb) => assert.deepEqual((await nb.unseen()).sort(), ['awc', 'the curl crate', 'ureq 2']) });
      assert.deepEqual([found, calls], [wanted, []]);
      assert.deepEqual(wanted, { stdout: ['ureq', 'ureq', 'curl', 'multi', 'awc'].map((name) => `${name} {"route":"json","ok":true}\n`).join(''), stderr: '', ended: 'exit code 0' });
    });

    describe('in less common ways', { skip: app !== 'new' && 'only the newer app does this' }, () => {
      it('has no call under a request that it was not made for', async () => {
        const { stdout, stderr, calls } = await under(['contexts']);
        assert.deepEqual([stdout, stderr], ['done\n', '']);
        const parents = {};
        for (const call of calls.filter((one) => one.source !== 'inbound' && caseOf(one))) {
          const parent = calls.find((one) => one.id === call.parentId);
          (parents[caseOf(call)] ??= new Set()).add(parent && pathOf(parent) + new URL(parent.url).search);
        }
        assert.deepEqual(Object.fromEntries(Object.entries(parents).map(([name, all]) => [name, [...all].join()])), {
          'own-ticking': '', 'own-driven': '', 'own-runtime': '',
          'in-place': '/place', 'in-runtime': '/runtime', 'in-driven': '/runtime', 'in-local': '/runtime',
          'in-one': '/upload?one', 'in-one-1': '/upload?one', 'in-one-2': '/upload?one',
          'in-two': '/upload?two', 'in-two-1': '/upload?two', 'in-two-2': '/upload?two',
        });
      });

      it('leaves a clock alone that a test has stopped', async () => {
        const rules = writeRules('clock.json', [
          { id: 'late', url: '*/late', delayMs: 300 },
          { id: 'answer', url: '*/answer', delayMs: 300, response: { status: 200, headers: {}, body: 'ok' } },
        ]);
        const { stdout } = await alone(['clock']);
        assert.equal(stdout, ['first', 'late', 'answer'].map((name) => `${name} 200 OK b"ok" after 0ns\n`).join(''));
        const { calls, ...found } = await under(['clock'], { options: ['--mocks', rules] });
        assert.deepEqual(found, { stdout, stderr: '', ended: 'exit code 0' });
        assert.deepEqual(calls.map((call) => [pathOf(call), call.status, call.mocked]), [['/first', 200, undefined], ['/late', 200, 'late'], ['/answer', 200, 'answer']]);
      });

      it('can fork at any time', async () => {
        const [wanted, { calls, ...found }] = await Promise.all([alone(['forks']), under(['forks'])]);
        assert.equal(wanted.stdout, `${3 << 8}\n`.repeat(12));
        assert.deepEqual(found, wanted);
        assert.equal(calls.filter((call) => caseOf(call) === 'forked').length, 12);
      });
    });

    it('ends the way it would without netbridge', async () => {
      const ways = { ByItself: [], WithACode: [], ByAPanic: [], ByAPanicInAThread: [], AtOnce: [], WithACallNobodyWaitsFor: ['forgotten'], WithAThreadThatGoesOn: [] };
      const queue = Object.entries(ways);
      await Promise.all([1, 2].map(async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const [way, names] = next;
          const [wanted, { calls, ...found }] = await Promise.all([alone(['ends', way]), under(['ends', way])]);
          assert.deepEqual(found, wanted, way);
          // Nothing can be told by a process that ends at once.
          if (way !== 'AtOnce') assert.deepEqual(calls.map(caseOf).sort(), ['before', ...names].sort(), way);
        }
      }));
    });

    it('has its calls in the list, and ends in time, when reading its debug info takes long', { skip: process.platform !== 'linux' && 'only Linux can slow that down' }, async () => {
      // As on a busy machine that has to get the program from the disk: with this, a program takes half a minute to open its own file.
      const library = path.join(dir, 'slow.so');
      const source = write('slow.c', `
        #define _GNU_SOURCE
        #include <dlfcn.h>
        #include <errno.h>
        #include <fcntl.h>
        #include <stdarg.h>
        #include <string.h>
        #include <unistd.h>
        #define SLOW(open) int open(const char *file, int flags, ...) { \\
          va_list rest; va_start(rest, flags); int mode = flags & O_CREAT ? va_arg(rest, int) : 0; va_end(rest); \\
          const char *name = strrchr(file, '/'); \\
          if (name && !strcmp(name + 1, "shop") && !strcmp(program_invocation_short_name, "shop")) sleep(30); \\
          return ((int (*)(const char *, int, ...)) dlsym(RTLD_NEXT, #open))(file, flags, mode); }
        SLOW(open)
        SLOW(open64)
      `);
      assert.equal(spawnSync('cc', ['-w', '-shared', '-fPIC', '-o', library, source, '-ldl'], { encoding: 'utf8' }).stderr, '');
      const wanted = await alone(['cases', 'rqGet', 'rqPost', 'rqForm']);
      const since = Date.now();
      const { calls, ...found } = await under(['cases', 'rqGet', 'rqPost', 'rqForm'], { env: { LD_PRELOAD: library } });
      assert.ok(Date.now() - since < 20_000, `it took ${Date.now() - since} ms`);
      assert.deepEqual(found, wanted);
      assert.deepEqual(calls.map((call) => [pathOf(call), call.stack]), [['/json', []], ['/echo', []], ['/echo', []]]);
    });

    it('ends by a signal the way it would without netbridge', async () => {
      await Promise.all([['ByASignal', 'SIGTERM'], ['ByASignal', 'SIGHUP'], ['ByASignal', 'SIGKILL'], ['AfterASignal', 'SIGINT']].map(async ([way, signal]) => {
        const collector = await startSlowCollector({ after: 1 });
        const results = [];
        for (const file of [plain, ours]) {
          const env = { ...rustEnv(path.join(ROOT, 'dist'), {}), NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' };
          const child = spawn(file, ['ends', way], { env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
          let said = '';
          child.stdout.on('data', (text) => (said += text));
          child.stderr.on('data', (text) => (said += text));
          const closed = new Promise((resolve) => child.on('close', (...how) => resolve(how)));
          await waitFor(() => said.includes('waiting'), { label: `the app: ${said}` });
          const since = Date.now();
          child.kill(signal);
          results.push([said, ...(await closed)]);
          assert.ok(Date.now() - since < 1500, `${signal} took ${Date.now() - since} ms`);
        }
        collector.close();
        assert.deepEqual(results[1], results[0], signal);
      }));
    });

    it('can talk to netbridge itself, which is not a call to show or to mock', async () => {
      const mocks = writeRules('all.json', [{ id: 'all', url: '*', fail: 'ECONNREFUSED' }]);
      const { stdout, stderr, ended, calls } = await under(['own'], { options: ['--mocks', mocks] });
      assert.deepEqual([stdout, stderr, ended, calls], ['done\n', '', 'exit code 0', []]);
    });

    it('can make many calls at the same time', async () => {
      const { stdout, stderr, calls } = await under(['storm']);
      assert.deepEqual([stdout, stderr], ['300\n', '']);
      assert.equal(new Set(calls.map((call) => call.id)).size, 300);
      for (const { url, reqBody, resBody } of calls) {
        const body = `body ${new URL(url).searchParams.get('case')}`;
        assert.deepEqual([reqBody, resBody], [body, JSON.stringify({ echoed: body })]);
      }
    });

    it('has only the beginning of a long body in the list', async () => {
      const { stdout, stderr, calls } = await under(['long', '300000'], { env: { NETBRIDGE_BODY_LIMIT: '2KB' } });
      const size = 300_000 + '{"echoed":""}'.length;
      assert.deepEqual([stdout, stderr], [`${size}\n`, '']);
      const [{ reqBody, reqBodyTruncated, reqBodySize, resBody, resBodyTruncated, resBodySize }] = calls;
      assert.deepEqual([reqBody.length, reqBodyTruncated, reqBodySize], [2048, true, 300_000]);
      assert.deepEqual([resBody.length, resBodyTruncated, resBodySize], [2048, true, size]);
    });

    it('has the error of the app in the list if a server says something odd', async () => {
      const answers = {
        more: 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok, and more',
        cut: 'HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nok',
        chunks: 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\nnonsense\r\n',
        nonsense: 'hello\r\n\r\n',
        switch: 'HTTP/1.1 101 Switching Protocols\r\nupgrade: other\r\n\r\n',
        silent: '',
      };
      const server = net.createServer((socket) => socket.on('error', () => {}).on('data', (data) => socket.end(answers[/^GET \/(\w+)/.exec(data)?.[1]])));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const args = ['odd', String(server.address().port)];
        const [wanted, { calls, ...found }] = await Promise.all([alone(args), under(args)]);
        assert.deepEqual(found, wanted);
        const of = (name) => calls.find((call) => pathOf(call) === `/${name}`);
        assert.deepEqual([of('more').status, of('more').resBody, of('more').error], [200, 'ok', undefined]);
        for (const name of ['cut', 'chunks', 'nonsense', 'silent']) assert.ok(of(name).error, name);
        assert.equal(of('switch').status, 101);
      } finally {
        server.close();
      }
    });

    describe('under a netbridge that is slow', { concurrency: true }, () => {
      const started = [];
      after(() => {
        for (const { child, collector } of started) {
          child.kill();
          collector.close();
        }
      });

      /** Start an app that makes a call, two more after `goOn()`, and then stays until `end()`. `line()` waits for the next line that it prints. */
      async function start(options, { size = 1, env } = {}) {
        const collector = await startSlowCollector({ rules: [{ id: 'r', enabled: true, method: '', url: '*mocked', fail: 'by a rule' }], ...options });
        const own = { NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' };
        const child = spawn(ours, ['slow', String(size)], { cwd: dir, env: { ...process.env, ...envOf(own), ...env }, stdio: 'pipe' });
        const printed = { stdout: '', stderr: '' };
        for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (printed[name] += text));
        const ended = new Promise((resolve) => child.on('close', resolve));
        started.push({ child, collector });
        let count = 0;
        return {
          collector,
          async line() {
            const at = count++;
            return waitFor(() => printed.stdout.split('\n').slice(0, -1)[at], { timeoutMs: 60_000, label: `line ${at} of ${JSON.stringify(printed)}` });
          },
          goOn: () => child.stdin.write('\n'),
          async end() {
            child.stdin.end('\n');
            assert.deepEqual([await ended, printed.stderr], [0, '']);
            assert.deepEqual(collector.told.filter((message) => message.isEarly), [], 'it is told nothing before it has said what it is');
          },
          /** How each call ended, of those that the collector knows about. */
          calls() {
            const { told: all } = collector;
            const last = (id) => all.filter((message) => message.id === id).pop().phase;
            return all.filter((message) => message.phase === 'start' && message.source !== 'inbound').map(({ id, url }) => `${new URL(url).searchParams.get('case')} ${last(id)}`);
          },
        };
      }

      it('has its mock rules from the first call on', async () => {
        const one = await start({ after: 400 }); // it waits for two seconds
        assert.match(await one.line(), /by a rule/);
        one.goOn();
        assert.equal(await one.line(), '200 200 at once');
        await one.end();
        assert.deepEqual(one.calls(), ['mocked error', 'two end', 'three end']);
      });

      it('waits for them once, and tells of its calls as soon as it can', async () => {
        const one = await start();
        assert.equal(await one.line(), '200');
        one.goOn();
        assert.equal(await one.line(), '200 200 at once');
        setTimeout(one.collector.answer, 500);
        await one.end();
        assert.deepEqual(one.calls(), ['mocked end', 'two end', 'three end']);
      });

      it('ends by itself if there is never an answer', async () => {
        const one = await start();
        await one.line();
        one.goOn();
        await one.line();
        await one.end();
        assert.deepEqual(one.calls(), []);
      });

      it('reaches the backend when nobody is there who could answer for that', async () => {
        const one = await start({ after: 1, rules: [{ id: 'r', enabled: true, method: '', url: '*two', response: { status: 418 } }] });
        assert.equal(await one.line(), '200');
        one.collector.refuse();
        one.goOn();
        assert.equal(await one.line(), '200 200 at once');
        await one.end();
        assert.deepEqual(one.calls(), ['mocked end', 'two end', 'three end']);
        assert.deepEqual(one.collector.told.filter((message) => message.mocked), []);
      });

      it('is not held up when nobody takes in what it tells', async () => {
        const one = await start({ after: 1 }, { size: 3_000_000, env: { NETBRIDGE_BODY_LIMIT: '4000000' } });
        assert.match(await one.line(), /by a rule/);
        one.collector.pause();
        one.goOn();
        assert.equal(await one.line(), '200 200 at once');
        await sleep(2500);
        one.collector.resume();
        await waitFor(() => one.calls().includes('three end'), { label: 'all that there was to tell' });
        await one.end();
        assert.deepEqual(one.calls(), ['mocked error', 'two end', 'three end']);
      });
    });

    it('goes on without netbridge when that is gone, and without its mock rules', async () => {
      const mocks = writeRules('gone.json', [{ id: 'm', url: '*mocked', response: { status: 418, headers: {}, body: '' } }]);
      const seen = () => (fs.existsSync(path.join(dir, 'told')) ? fs.readFileSync(path.join(dir, 'told'), 'utf8') : '');
      const nb = await runCli({ args: ['--mocks', mocks], command: [ours, 'goesOn', dir], env: envOf() });
      await waitFor(() => seen() === '418\n', { label: 'the first call', timeoutMs: 30_000 });
      nb.child.kill('SIGKILL');
      await nb.exited;
      await sleep(50);
      write('gone', '');
      await waitFor(() => seen().endsWith('at once\n'), { label: 'the calls after it' });
      assert.equal(seen(), '418\n200 200 200 200 200\nat once\n');
      await nb.stop();
    });

    });

    describe('with an error in netbridge, wherever that is', () => {
      // The agent of this one can be told to fail. Cargo tells its builds apart by the name of the file.
      const home = path.join(dir, 'netbridge');
      const cli = path.join(home, 'dist', 'cli.js');
      before(async () => {
        for (const part of ['dist', 'ui', 'package.json']) await fs.promises.cp(path.join(ROOT, part), path.join(home, part), { recursive: true });
        const wrapper = rustWrapper(path.join(home, 'dist'));
        fs.renameSync(wrapper, wrapper.replace('rustc-', 'rustc-fa17'));
        const { ended, stderr } = await under([], { command: BUILD, cli, env: { NETBRIDGE_RUST_FAULTS: '1' }, timeoutMs: 900_000 });
        assert.equal(ended, 'exit code 0', stderr);
        assert.doesNotMatch(stderr, /^\[netbridge\]/m);
        keep(faulty);
      }, { timeout: 900_000 });

      it('makes its calls as ever', async () => {
        const sources = path.join(ROOT, 'agents', 'rust', 'agent');
        const faults = new Set(fs.readdirSync(sources).flatMap((name) => [...fs.readFileSync(path.join(sources, name), 'utf8').matchAll(/\bquiet\(\s*"(\w+)"/g)].map(([, fault]) => fault)));
        assert.ok(faults.size >= 20, [...faults].join(' '));
        const rules = writeRules('faults.json', [{ id: 'late', url: '*Get', delayMs: 1 }]);
        const names = ['rqGet', 'rqPost', 'rqUpload', 'rqRedirect', 'rqRefused', 'rqGivenUp', 'rqSpawned', 'rbPost', 'urPost', 'urRefused', 'hyDirect', 'serverTwo', 'serverStream', 'serverPanics', 'grpcUnary', 'grpcNotFound'];
        const wanted = await alone(['cases', ...names]);
        const queue = [...faults, undefined];
        await Promise.all([1, 2, 3].map(async () => {
          while (queue.length) {
            const fault = queue.shift();
            const { calls, ...found } = await under([], { command: [faulty, 'cases', ...names], cli, options: ['--mocks', rules], env: { NETBRIDGE_RUST_FAULT: fault ?? '', NETBRIDGE_DEBUG: '' } });
            assert.deepEqual(found, wanted, fault);
            if (!fault) assert.ok(calls.length >= 18);
          }
        }));
      });
    });

    // Last, as it changes what is in the target folder.
    it('is built without netbridge as it was, and with it is not built again', async () => {
      const builds = [];
      for (const how of [alone, under, alone]) {
        const { stderr, ended } = await how([], { command: BUILD });
        builds.push([ended, /Compiling (?!shop)/.test(stderr), hashOf(built)]);
      }
      const [first, last] = [plain, ours].map(hashOf);
      assert.notEqual(first, last);
      assert.deepEqual(builds, [['exit code 0', false, first], ['exit code 0', false, last], ['exit code 0', false, first]]);
      assert.deepEqual(contentOf(project), content);
      const command = ['cargo', 'run', '--quiet', '--locked', '--', 'cases', 'rqGet'];
      const wanted = await alone([], { command });
      // The app makes this one as it starts. If the machine has much to do, that may be before its lines can be found: see PATIENCE in stack.rs.
      let line;
      for (let i = 0; i < 5 && !line; i++) {
        const { calls, ...found } = await under([], { command });
        assert.deepEqual(found, wanted);
        assert.deepEqual(calls.map(told), [JSON_]);
        line = calls[0].stack[0];
      }
      assert.match(line.file, /cases\.rs$/);
      await alone([], { command: BUILD });
      assert.equal(hashOf(built), first);
    });
  });
}

describe('the wrapper for rustc', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-wrapper-')));
  after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dist = path.join(ROOT, 'dist');

  it('calls the one that there was', { skip: missing && !rustWrapper(dist) }, () => {
    const of = (env) => rustEnv(dist, { CARGO_HOME: path.join(home, 'none'), ...env }, home).NETBRIDGE_RUSTC_WRAPPER;
    assert.equal(rustEnv(dist, {}, home).RUSTC_WRAPPER, rustWrapper(dist));
    assert.equal(of({}), undefined);
    const nameOf = (env) => rustEnv(dist, env, home).__CARGO_DEFAULT_LIB_METADATA;
    assert.match(nameOf({}), /^netbridge-[0-9a-f]+$/);
    assert.equal(nameOf({ __CARGO_DEFAULT_LIB_METADATA: 'theirs netbridge-0123456789ab' }), `theirs ${nameOf({})}`);
    assert.equal(of({ RUSTC_WRAPPER: 'sccache' }), 'sccache');
    assert.equal(of({ RUSTC_WRAPPER: rustWrapper(dist), NETBRIDGE_RUSTC_WRAPPER: 'sccache' }), 'sccache');
    fs.mkdirSync(path.join(home, '.cargo'));
    const config = (text) => fs.writeFileSync(path.join(home, '.cargo', 'config.toml'), text);
    config('[build]\njobs = 2\nrustc-wrapper = "sccache" # faster\n[net]\n');
    assert.equal(of({}), 'sccache');
    assert.equal(of({ RUSTC_WRAPPER: '' }), undefined);
    config('[net]\nrustc-wrapper = "no"\n');
    assert.equal(of({}), undefined);
    config('[build]\nrustc-wrapper = "tools/cache"\n');
    assert.equal(of({}), path.join(home, 'tools', 'cache'));
    fs.rmSync(path.join(home, '.cargo'), { recursive: true });
  });

  it('is not for what cargo install builds', { skip: missing, timeout: 600_000 }, async () => {
    const project = path.join(home, 'tool');
    const lock = fs.readFileSync(path.join(APPS, (given ?? 'new').split(',')[0], 'Cargo.lock'), 'utf8').replace('name = "shop"', 'name = "tool"');
    const [, version] = /name = "tokio"\nversion = "(.*?)"/.exec(lock);
    const files = {
      'Cargo.toml': `[package]\nname = "tool"\nversion = "0.0.0"\nedition = "2021"\n[dependencies]\ntokio = { version = "=${version}", features = ["rt"] }\n[workspace]\n`,
      'Cargo.lock': lock,
      'src/main.rs': 'fn main() { tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(async { tokio::spawn(async {}).await.unwrap() }) }\n',
      '.cargo/config.toml': '[alias]\nput = "install --debug"\nput-it = ["put", "--force"]\nmake = "build"\n',
    };
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
      fs.writeFileSync(path.join(project, name), text);
    }
    const env = { ...rustEnv(dist, process.env, project), CARGO_TARGET_DIR: path.join(project, 'target'), CARGO_NET_OFFLINE: 'true' };
    const root = path.join(project, 'root');
    /** Whether netbridge is in the program that this makes. */
    const has = async (args, file, more = env) => {
      const { stderr, ended } = await run(['cargo', ...args], { cwd: project, env: more });
      assert.equal(ended, 'exit code 0', stderr);
      return fs.readFileSync(file).includes('__netbridge_agent');
    };
    const [built, put] = [path.join(project, 'target', 'debug', 'tool'), path.join(root, 'bin', 'tool')];
    const to = ['--path', '.', '--root', root];
    assert.equal(await has(['build'], built), !isOldCargo);
    assert.equal(await has(['install', '--debug', ...to], put), false);
    assert.equal(await has(['build'], built), !isOldCargo, 'the build after an install');
    assert.equal(await has(['--color', 'never', 'install', '--debug', '--force', ...to], put), false);
    fs.rmSync(path.join(project, 'target'), { recursive: true });
    assert.equal(await has(['put-it', ...to], put), false);
    assert.equal(await has(['make'], built), !isOldCargo);
    assert.equal(await has(['put-it', ...to], put), false);
    assert.equal(await has(['build'], built, { CARGO_TARGET_DIR: env.CARGO_TARGET_DIR, CARGO_NET_OFFLINE: 'true' }), false);
  });

  it('leaves a crate alone that is not as expected', () => {
    for (const [name, version] of [['hyper', '2.0.0'], ['curl', '0.4.36']]) assert.match(patchCrate(name, version, () => ''), /no patch/);
    for (const [name, version] of [['hyper', '1.0.0'], ['tokio', '1.0.0'], ['reqwest', '0.12.0'], ['ureq', '2.0.0'], ['curl', '0.4.51'], ['awc', '3.0.0']]) {
      assert.match(patchCrate(name, version, () => 'pub fn other() {}'), /has 0 of/);
      assert.match(patchCrate(name, version, () => undefined), /isn't there/);
    }
    assert.ok(Object.keys(PATCHES).length >= 9);
  });
});
