/**
 * Apps on .NET. They must not notice netbridge, and their calls have to be in
 * the list, each under the request it was made for. The app for that is built
 * here. Without an SDK on this machine, or without what it needs from NuGet,
 * the tests are left out, unless NETBRIDGE_TEST_DOTNET names the `dotnet` that
 * has to work, see ci.yml. NETBRIDGE_TEST_DOTNET_FRAMEWORK can say which version
 * the app runs on, such as net10.0.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { grpcCodeName } = require('../dist/grpc.js');
const { dotnetAgent } = require('../dist/dotnet.js');
const windows = process.platform === 'win32';
const given = process.env.NETBRIDGE_TEST_DOTNET;
const dotnet = given ?? 'dotnet';
const framework = process.env.NETBRIDGE_TEST_DOTNET_FRAMEWORK;
const HOOK = dotnetAgent(path.join(ROOT, 'dist'));
const FIXTURE = path.join(FIXTURES, 'dotnet');

// An SDK that greets, looks for updates or leaves servers behind is of no use here. And errors are to be in English.
Object.assign(process.env, { DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_CLI_UI_LANGUAGE: 'en', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true' });
// The app is built for .NET 8 if nobody says something else, and runs on the newest one that is there.
process.env.DOTNET_ROLL_FORWARD = framework ? 'Minor' : 'LatestMajor';

/** Why there are no tests, if there are none. */
let missing = !HOOK && 'netbridge was built without the agent';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-dotnet-'));
const APP = path.join(dir, 'app', 'app.dll');
if (HOOK || given) {
  const { status, stdout, error } = spawnSync(dotnet, ['build', FIXTURE, '-o', path.dirname(APP), '-v', 'q', '-nr:false', '-p:UseSharedCompilation=false', ...(framework ? [`-p:TestedFramework=${framework}`] : [])], { encoding: 'utf8' });
  if (status !== 0) missing = `the app can't be built: ${error?.message ?? stdout}`;
}
if (given) assert.ok(!missing, missing);

/** Text without what is different each time. */
const same = (text) => text.replaceAll('\r\n', '\n');

/**
 * A port for a server that is started next. The system gives none of these to
 * anyone who asks for any port, which other tests do hundreds of times. And as
 * the server needs a while to take it, no port is given out twice, nor by two
 * runs of these tests that are started together. One of them is left out:
 * fetch() asks nobody on 10080, which it has in its list of bad ports.
 */
let nextPort = 10_000 + (process.pid % 1000) * 10;
const freePort = () =>
  new Promise((resolve) => {
    const port = nextPort++;
    if (port === 10_080) return resolve(freePort());
    const server = net.createServer().on('error', () => resolve(freePort()));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });

describe('an app on .NET', { skip: missing, concurrency: 3 }, () => {
  let origin;
  before(async () => {
    origin = await startOrigin();
  });
  after(async () => {
    await origin?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const write = (name, text) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const writeRules = (name, rules) => write(name, JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));
  const envOf = (env) => ({ ORIGIN: origin.url, NETBRIDGE_DEBUG: '1', ...env });

  /** Run a part of the app to its end, without netbridge. */
  async function alone(args, { env, cwd = dir } = {}) {
    const child = spawn(dotnet, [APP, ...args], { cwd, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. `look` gets it before it stops. */
  async function under(args, { env, cwd = dir, options = [], command = [dotnet, APP, ...args], cli, timeoutMs = 100_000, look } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd, cli });
    try {
      const { printed } = nb;
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(printed.stderr), { timeoutMs, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
      await look?.(nb);
      const stderr = printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
      return { stdout: same(printed.stdout), stderr: same(stderr), ended: end.exec(printed.stderr)[1], calls };
    } finally {
      await nb.stop();
    }
  }

  const pathOf = (call) => new URL(call.url).pathname;
  const queryOf = (call) => new URL(call.url).search.slice(1);
  const linesOf = (call) => call.stack.map(({ file, line, name }) => `${path.basename(file)}:${line} ${name ?? ''}`.trim());

  describe('that calls others in many ways', () => {
    let calls;
    let seen;
    const JSON_ = 'GET /json > 200 OK {"route":"json","ok":true}';
    const GZIP = 'GET /gzip > 200 OK {"route":"gzip","compressed":true}';
    const CANCELED = 'TaskCanceledException: the app canceled the call, or its time was up';
    const SHOP = 'POST /shop.v1.Shop';
    const shoe = (id) => `{"id":"${id}","name":"Shoe ü","price":{"cents":"9007199254740993","currency":"EUR"},"tags":["new","red"],"kind":"SHOE","weight":0.5,"image":"AP8=","sizes":{"m":3}}`;
    const TWO = '[{"id":"1"},{"id":"2"}]';
    const echo = (body, method = 'POST') => `${method} /echo ${body} > 200 OK ${JSON.stringify({ echoed: body })}`;
    // The calls of each case: what was sent, and what came of it.
    const EXPECTED = {
      AtTheSameTime: [JSON_, JSON_, JSON_],
      Callbacks: [JSON_],
      BadRequests: ["POST /echo > InvalidOperationException: the app's own"],
      Big: ['GET /big > 200 OK b'],
      Cancelled: [new RegExp(`^GET /slow > (200 OK )?${CANCELED}$`)],
      ClosedByTheServer: [/^GET \/boom > \w+: The response ended prematurely\.( \(ResponseEnded\))?$/],
      Expects: [echo('wanted')],
      GetString: [JSON_],
      GivenUp: ['GET /slow > 200 OK cancelled'],
      GrpcRefused: [`${SHOP}/GetProduct > UNAVAILABLE refused`],
      GrpcStreams: [
        `${SHOP}/ListProducts {} > 200 OK ${TWO}`,
        `${SHOP}/ListProducts {"id":"all"} > 200 CANCELLED gRPC call disposed. [{"id":"1"}] cancelled`,
        `${SHOP}/AddProducts ${TWO} > 200 OK {"count":2}`,
        `${SHOP}/Chat ${TWO} > 200 OK ${TWO}`,
      ],
      GrpcTooLate: [`${SHOP}/GetProduct {"id":"late"} > DEADLINE_EXCEEDED the deadline was over`],
      GrpcUnary: [
        `${SHOP}/GetProduct {"id":"7"} > 200 OK ${shoe(7)}`,
        `${SHOP}/GetProduct {"id":"none"} > 200 NOT_FOUND no such product: ü`,
        `${SHOP}/GetProduct {"id":"oops"} > 200 UNKNOWN Exception was thrown by handler.`,
        `${SHOP}/GetProduct {"id":"8"} > 200 OK ${shoe(8)}`,
      ],
      Gzip: [GZIP],
      GzipAsItIs: [GZIP],
      Handlers: [echo('twice'), echo('twice')],
      Head: ['HEAD /json > 200 OK'],
      Http2: ['POST /two over two > 200 over two'],
      NotFound: ['GET /nowhere > 404 Not Found'],
      OnceMore: Array(2).fill('GET /once-more > 200 OK ok'),
      OnlyTheStream: ['GET /slow > 200 OK'],
      Password: ['POST /secret once > 200 OK Basic bWU6c2VjcmV0 once'],
      Plugin: [JSON_],
      PostForm: [/^POST \/echo --part\r\nContent-Type: text\/plain; charset=utf-8\r\n[^>]*> 200 OK \{"echoed":"--part/],
      PostJson: ['POST /echo {"a":[1,"\\u00FC"]} > 200 OK {"echoed":"{\\"a\\":[1,\\"\\\\u00FC\\"]}"}'],
      PostNothing: ['POST /echo > 200 OK {"echoed":""}'],
      PostStream: [echo('one two', 'PUT')],
      Redirect: ['GET /moved > 302 Found', JSON_],
      Refused: ['GET / > refused'],
      Server: [JSON_, 'GET /terse > 200 {"route":"terse"}'],
      Synchronous: [echo('sync')],
      TooBigForTheApp: ['GET /big > 200 OK b HttpRequestException: Cannot write more bytes to the buffer than the configured maximum buffer size: 1000.'],
      TooSlow: [new RegExp(`^GET /slow > (200 OK )?${CANCELED}$`)],
      WebRequests: [echo('old'), JSON_],
      WebSocket: ['GET /socket > 101 Switching Protocols'],
    };
    const caseOf = ({ url, reqHeaders }) => reqHeaders['x-case'] ?? new URL(url).searchParams.get('case');
    const told = ({ method, url, reqBody, status, statusText, grpc, resBody, cancelled, error }) => {
      // The words for it are those of the system.
      const how = /refused/i.test(error) ? 'refused' : error;
      const said = grpc ? [status, grpcCodeName(grpc.code), !error && grpc.message] : [status, statusText];
      const answer = resBody?.replace(/^(x+|b+)$/, (all) => all[0]);
      return [method, new URL(url).pathname, reqBody, '>', ...said, answer === 'x' ? '' : answer, cancelled && 'cancelled', how].filter(Boolean).join(' ');
    };

    before(async () => {
      const [plain, run] = await Promise.all([alone(['cases']), under(['cases'])]);
      calls = run.calls;
      seen = { plain, run: { ...run, calls: undefined } };
    });

    it('sees nothing of netbridge', () => {
      assert.deepEqual(seen.run, { ...seen.plain, calls: undefined });
      assert.deepEqual([seen.plain.stderr, seen.plain.ended], ['', 'exit code 0']);
    });

    it('has each call in the list', () => {
      const names = seen.plain.stdout.trim().split('\n').map((line) => line.split(' ')[0]);
      assert.deepEqual(names, Object.keys(EXPECTED).sort());
      for (const name of names) {
        const found = calls.filter((call) => caseOf(call) === name && call.source !== 'inbound').map(told);
        const lacking = EXPECTED[name].filter((wanted) => {
          const i = wanted instanceof RegExp ? found.findIndex((one) => wanted.test(one)) : found.indexOf(wanted);
          if (i >= 0) found.splice(i, 1);
          return i < 0;
        });
        assert.deepEqual({ lacking, others: found }, { lacking: [], others: [] }, name);
      }
    });

    it('has the line that each call was made from', () => {
      const sources = Object.fromEntries(['Cases.cs', 'Shops.cs'].map((name) => [name, fs.readFileSync(path.join(FIXTURE, name), 'utf8').split(/\r?\n/)]));
      for (const call of calls.filter((one) => one.source !== 'inbound' && caseOf(one) in EXPECTED && caseOf(one) !== 'Plugin')) {
        assert.ok(call.stack.length, `${call.url} has no line`);
        const [{ file, line, name }] = call.stack;
        const [of, source] = [`${call.url} is from ${linesOf(call).join(', ')}`, sources[path.basename(file)]];
        assert.match(source[line - 1], /[cC]lient\.|request\.|shop\.|ShopClient|socket\.ConnectAsync|base\.SendAsync/, of);
        const start = source.findIndex((text) => text.includes(`Task<object?> ${caseOf(call)}()`));
        const end = source.findIndex((text, i) => i >= start && (/^ {4}\}(\);)?$/.test(text) || (i === start && text.endsWith(';'))));
        assert.ok(line - 1 >= start && line - 1 <= end, of);
        assert.equal(name, `${path.basename(file, '.cs')}.${caseOf(call)}`, of);
      }
    });

    it('knows which calls went over HTTP/2', () => {
      for (const call of calls.filter((one) => one.source !== 'grpc' && one.source !== 'inbound')) assert.equal(call.http2 ?? false, caseOf(call) === 'Http2', call.url);
      assert.deepEqual(calls.find((call) => caseOf(call) === 'Http2').resTrailers, { 'x-took': '3ms' });
    });

    it('has the headers that go out by themselves', () => {
      const [{ reqHeaders }] = calls.filter((call) => caseOf(call) === 'PostJson');
      assert.deepEqual(reqHeaders, { host: new URL(origin.url).host, 'content-type': 'application/json; charset=utf-8', 'transfer-encoding': 'chunked' });
      const [nothing] = calls.filter((call) => caseOf(call) === 'PostNothing');
      assert.equal(nothing.reqHeaders['content-length'], '0');
      const [secret] = calls.filter((call) => caseOf(call) === 'Password');
      assert.equal(secret.reqHeaders.authorization, '«redacted»');
    });

    it('has the calls of a server under the request they were made for', () => {
      const requests = calls.filter((call) => call.source === 'inbound' && call.url.includes('in=Server'));
      assert.deepEqual(requests.map((request) => [request.method, pathOf(request), request.status, request.state, ...calls.filter((call) => call.parentId === request.id).map(pathOf)]), [
        ['GET', '/users/a%20b', 200, 'done', '/json'],
        ['POST', '/later', 202, 'done', '/terse'],
      ]);
      assert.equal(requests[0].resHeaders['x-of'], 'the app');
    });

    it('has the calls of a gRPC server under the request they were made for', () => {
      const requests = (name) => calls
        .filter((call) => call.source === 'inbound' && call.reqHeaders['x-case'] === name)
        .map(({ id, url, grpc, error }) => {
          const made = calls.filter((call) => call.parentId === id).map(pathOf);
          return [new URL(url).pathname.split('/').pop(), grpc ? grpcCodeName(grpc.code) : error, ...made].join(' ');
        });
      assert.deepEqual(requests('GrpcUnary'), ['OK', 'NOT_FOUND', 'UNKNOWN', 'OK'].map((code) => `GetProduct ${code} /json`));
      const [whole, cut, ...others] = requests('GrpcStreams');
      assert.deepEqual([whole, others], ['ListProducts OK /terse /terse', []]);
      assert.match(cut, /^ListProducts .+ \/terse$/);
      assert.deepEqual(requests('GrpcTooLate').map((line) => line.split(' ').at(-1)), ['/json']);
    });

    it('has the metadata of gRPC calls', () => {
      const metadata = ({ reqHeaders, resHeaders, resTrailers }) => ({ 'x-bin': reqHeaders['x-bin'], 'x-server': resHeaders['x-server'], bin: resHeaders['x-bin'], 'x-took': resTrailers?.['x-took'] });
      for (const source of ['grpc', 'inbound']) {
        const [first, none] = calls.filter((call) => call.source === source && call.reqHeaders['x-case'] === 'GrpcUnary');
        assert.deepEqual(metadata(first), { 'x-bin': 'AP8=', 'x-server': 'one', bin: 'AP8=', 'x-took': '3ms' }, source);
        assert.equal((none.resTrailers ?? none.resHeaders)['x-reason'], 'unknown', source);
      }
    });
  });

  it('is not harmed by an error in netbridge, wherever that is', async () => {
    // The agent of this netbridge can be told to fail.
    const home = path.join(dir, 'faulty');
    for (const part of ['dist', 'ui', 'package.json']) await fs.promises.cp(path.join(ROOT, part), path.join(home, part), { recursive: true });
    const cli = path.join(home, 'dist', 'cli.js');
    const woven = await alone(['weaver', path.join(path.dirname(HOOK), 'netbridge-agent.dll'), path.join(home, 'dist', 'agents', 'dotnet', 'netbridge-agent.dll')]);
    assert.deepEqual([woven.stderr, woven.ended], ['', 'exit code 0']);
    const methods = woven.stdout.trim().split('\n');
    assert.ok(methods.length > 200, String(methods.length));
    // They change nothing that the app sees, but have it look for one with each call, and wait.
    const file = writeRules('faults.json', [
      { id: 'never', url: 'http://nowhere.test/*/a', response: { status: 200, headers: {}, body: '"' } },
      { id: 'late', url: '*case=GetString', delayMs: 1 },
    ]);
    const parts = 4; // most of the time they wait for something
    const runs = Array.from({ length: parts }, (_, i) => under(['faults', String(i), String(parts)], { options: ['--mocks', file], cli, timeoutMs: 150_000 }));
    for (const { stdout, ended } of await Promise.all(runs)) {
      assert.equal(ended, 'exit code 0', stdout);
      assert.match(stdout, /^tried \d\d+ methods, \d+ of them are not called in the cases\n$/);
    }
    // These are only called when a process starts or ends.
    const once = methods.filter((name) => /^(End\.(Watch|get_IsLast)|Lines\.(Watch|Requests\.\.ctor|Requests\.OnEventSourceCreated)|Link\.(Connect|Meet|Read|Close|Disconnect|Announce)|Rule\.(Parse|\.ctor))$/.test(name));
    assert.ok(once.length >= 10, String(once));
    const wanted = 'GetString "{\\"route\\":\\"json\\",\\"ok\\":true}"\n';
    await Promise.all([0, 1, 2].map(async (nth) => {
      for (const name of once.filter((_, i) => i % 3 === nth)) {
        const { stdout, ended } = await under(['cases', 'GetString'], { env: { NETBRIDGE_FAULT: String(methods.indexOf(name) + 1) }, options: ['--mocks', file], cli });
        assert.deepEqual([stdout, ended], [wanted, 'exit code 0'], name);
      }
    }));
  });

  it('is not harmed by a netbridge that is broken', async () => {
    const agent = fs.readFileSync(path.join(path.dirname(HOOK), 'netbridge-agent.dll'));
    const damages = { missing: undefined, empty: '', nonsense: 'MZ, or not', cut: agent.subarray(0, 20_000), another: fs.readFileSync(HOOK) };
    await Promise.all(Object.entries(damages).map(async ([name, content]) => {
      const hook = write(path.join('broken', name, 'netbridge-hook.dll'), fs.readFileSync(HOOK));
      if (content !== undefined) write(path.join('broken', name, 'netbridge-agent.dll'), content);
      const env = { DOTNET_STARTUP_HOOKS: hook, NETBRIDGE_PORT: '9', NETBRIDGE_TOKEN: 'x', NETBRIDGE_DEBUG: '' };
      assert.deepEqual(await alone(['cases', 'GetString'], { env }), { stdout: 'GetString "{\\"route\\":\\"json\\",\\"ok\\":true}"\n', stderr: '', ended: 'exit code 0' }, name);
    }));
  });

  it('gets the answers that mock rules have', async () => {
    const file = writeRules('mocks.json', [
      { id: 'answer', url: '*/answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: { mocked: true } } },
      { id: 'nowhere', url: 'https://nowhere.test/*', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
      { id: 'refuse-late', url: '*/refuse?late*', fail: 'ECONNREFUSED', delayMs: 1500 },
      { id: 'refuse', url: '*/refuse*', fail: 'ECONNREFUSED' },
      { id: 'late', url: '*?late*', delayMs: 1500 },
      { id: 'moved', url: '*/gone*', response: { status: 302, headers: { location: '/json?after' }, body: '' } },
    ]);
    const { stdout, stderr, ended, calls } = await under(['mocks'], { options: ['--mocks', file] });
    assert.deepEqual([stderr, ended], ['', 'exit code 0']);
    const lines = stdout.trim().split('\n');
    assert.equal(lines.pop(), 'traced 3 3');
    const names = [...new Set(lines.map((line) => line.split(' ')[0]))];
    assert.deepEqual(names, ['async', 'headers', 'sync', 'get', 'stream', 'http2']);
    for (const name of names) {
      // The app finds in its request what it had put in there.
      const content = { get: 'none 1', stream: 'StreamContent 2' }[name] ?? 'StringContent 1';
      const request = (target) => `| ${target} ${name === 'http2' ? '2.0' : '1.1'} ${content}`;
      const sent = name === 'get' ? '' : 'sent';
      const refused = 'HttpRequestException: refused (ECONNREFUSED) < SocketException: refused';
      const found = lines.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
      assert.deepEqual(found.map((line) => line.replace(/: [^:<]+? (?=\(ECONN|\|)/g, ': refused ')), [
        `answer in time 418 yes /answer?by=${name} 1.1 {"mocked":true} ${request('/answer')}`,
        `nowhere in time 200 none /items?by=${name} 1.1 here ${request('/items')}`,
        `refuse in time ${refused} ${request('/refuse')}`,
        `refuse-late late ${refused} ${request('/refuse')}`,
        `late late 200 none /echo?late&by=${name} 1.1 {"echoed":"${sent}"} ${request('/echo')}`,
        `too-late in time TaskCanceledException: The request was canceled due to the configured HttpClient.Timeout of 0.3 seconds elapsing. < TimeoutException ${request('/echo')}`,
        // As HttpClient does it with an answer that isn't from a mock rule.
        `moved in time 200 none /json?after 1.1 {"route":"json","ok":true} | /json ${name === 'http2' ? '2.0' : '1.1'} none 1`,
        `real in time 200 none /echo?by=${name} 1.1 {"echoed":"${sent}"} ${request('/echo')}`,
      ], name);
      const mocked = calls.filter((call) => new URL(call.url).searchParams.get('by') === name).map((call) => [pathOf(call), call.mocked, call.mockAction, call.status, call.reqBody || '']);
      const [, , , , , tooLate] = mocked;
      assert.deepEqual(tooLate.slice(1, 4), ['late', 'delay', undefined], name);
      assert.deepEqual(mocked.filter((call) => call !== tooLate), [
        ['/answer', 'answer', 'response', 418, sent],
        ['/items', 'nowhere', 'response', 200, sent],
        ['/refuse', 'refuse', 'fail', undefined, ''],
        ['/refuse', 'refuse-late', 'fail', undefined, ''],
        ['/echo', 'late', 'delay', 200, sent],
        ['/gone', 'moved', 'response', 302, sent],
        ['/echo', undefined, undefined, 200, sent],
      ], name);
    }
  });

  it('ends the way it would without netbridge', async () => {
    const ways = {
      WithACode: [],
      ByExit: [],
      ByAnError: [],
      ByAnErrorWithACall: ['in-the-crash'],
      AtOnce: [],
      WithCallsAtTheEnd: ['at-the-end', 'at-the-very-end'],
      WithWorkToFinish: ['the-last', 'times=3&under-way'],
      WithACallThatGoesOn: ['goes-on'],
      WithACallNobodyWaitsFor: ['forgotten'],
      ...(!windows && { 'ByASignal TERM': [], 'ByASignal INT': [], 'ByASignal HUP': [], 'ByASignal KILL': [] }),
    };
    const queue = Object.entries(ways);
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [way, names] = next;
        const args = ['ends', ...way.split(' ')];
        const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
        // How the app got to the point where it ends itself is not the same twice.
        if (way === 'AtOnce') for (const one of [plain, run]) one.stderr = one.stderr.replace(/^ +at (?!Fixtures.*MoveNext).*\n/gm, '');
        assert.deepEqual(run, plain, way);
        assert.deepEqual(calls.map(queryOf).sort(), ['before', ...names].sort(), way);
        for (const { url, status } of calls) {
          // Windows drops what a process has just sent when it ends like that.
          if (windows && /^(AtOnce|ByAnError)/.test(way) && !status) continue;
          assert.equal(status, 200, `${way} ${url}`);
        }
      }
    }));
  });

  it('can talk to netbridge itself, which is not a call to show or to mock', async () => {
    const mocks = writeRules('all.json', [{ id: 'all', url: '*', fail: 'ECONNREFUSED' }]);
    const { stdout, stderr, ended, calls } = await under(['own'], { options: ['--mocks', mocks] });
    assert.deepEqual([stdout, stderr, ended, calls], ['[]\n[]\n', '', 'exit code 0', []]);
  });

  it('is captured when a script or program gives DOTNET_STARTUP_HOOKS a value of its own', async () => {
    write('start.cjs', `require('child_process').spawn(process.argv[2], [process.argv[3], 'cases', 'GetString'], { env: { ...process.env, DOTNET_STARTUP_HOOKS: ${JSON.stringify(APP)} }, stdio: 'inherit' });`);
    const set = windows ? `set DOTNET_STARTUP_HOOKS=${APP}&&` : `DOTNET_STARTUP_HOOKS=${APP}`;
    // Without a path in quotes: how those are read is another matter.
    const command = path.isAbsolute(dotnet) ? 'dotnet' : dotnet;
    const PATH = [...(path.isAbsolute(dotnet) ? [path.dirname(dotnet)] : []), process.env.PATH].join(path.delimiter);
    write('package.json', JSON.stringify({ private: true, scripts: { dev: `${set} ${command} app/app.dll cases GetString` } }));
    const runs = await Promise.all([
      under([], { command: ['npm', 'run', 'dev'], env: { PATH } }),
      under([], { command: [process.execPath, 'start.cjs', dotnet, APP] }),
    ]);
    for (const { stdout, calls } of runs) {
      assert.match(stdout, /^hooked\nGetString "\{/m);
      // npm may look for a newer npm.
      assert.equal(calls.filter((call) => call.url.startsWith(origin.url)).length, 1);
    }
  });

  for (const name of ["it's my folder", 'Bücher']) {
    it(`is captured by a netbridge in a folder that is called ${name}`, async () => {
      const home = path.join(dir, name);
      // Not by cpSync(): on Windows that of Node 22 gives the folder another name.
      for (const part of ['dist', 'ui', 'package.json']) await fs.promises.cp(path.join(ROOT, part), path.join(home, part), { recursive: true });
      const { calls, ...run } = await under(['cases', 'GetString'], { cli: path.join(home, 'dist', 'cli.js') });
      assert.deepEqual(run, { stdout: 'GetString "{\\"route\\":\\"json\\",\\"ok\\":true}"\n', stderr: '', ended: 'exit code 0' });
      assert.equal(calls.length, 1);
    });
  }

  it('has its calls under the requests from the first one on', async () => {
    const port = await freePort();
    const nb = await runCli({ command: [dotnet, APP, 'serve', String(port)], env: envOf(), cwd: dir });
    try {
      const ask = (target, method = 'GET') => fetch(`http://127.0.0.1:${port}${target}`, { method }).then(async (res) => [res.status, await res.text()]);
      assert.deepEqual(await waitFor(() => ask('/now?a=%20b').catch(() => undefined), { timeoutMs: 60_000, label: `the server\n${nb.output}` }), [200, '{"route":"json","ok":true}']);
      assert.equal((await ask('/twice'))[0], 200);
      assert.deepEqual(await ask('/nothing', 'HEAD'), [204, '']);
      const list = await nb.waitForRequests((all) => all.length === 7 && all.every(settled), `its calls\n${nb.output}`);
      const requests = list.filter((call) => call.source === 'inbound');
      assert.deepEqual(requests.map((request) => [request.url.slice(`http://127.0.0.1:${port}`.length), request.state, ...list.filter((call) => call.parentId === request.id).map(pathOf)]), [
        ['/now?a=%20b', 'done', '/json'],
        ['/twice', 'done', '/terse', '/gzip'],
        ['/nothing', 'done', '/json'],
      ]);
    } finally {
      await nb.stop();
    }
    assert.doesNotMatch(nb.output, /error in the \.NET agent/);
  });

  describe('that the SDK builds and starts', { concurrency: true }, () => {
    /** Without holding up this process, which is also the server that the other tests call. PowerShell takes its time. */
    const printedBy = async (command, ...args) => (await promisify(execFile)(command, args, { maxBuffer: 2 ** 26 })).stdout;
    // The app of these tests is also a hook, see Program.cs.
    const ways = { run: ['run'], 'run with a hook': ['run', '-e', `DOTNET_STARTUP_HOOKS=${APP}`], watch: ['watch', '--non-interactive', 'run'] };
    for (const [how, args] of Object.entries(ways)) {
      it(`is captured by dotnet ${how}`, async () => {
        const [port, cwd] = [await freePort(), path.join(dir, `my ${how}`)];
        const major = (await printedBy(dotnet, '--version')).split('.')[0];
        write(path.join(`my ${how}`, 'web.csproj'), `<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net${major}.0</TargetFramework></PropertyGroup></Project>`);
        const code = (name) => `
var app = Microsoft.AspNetCore.Builder.WebApplication.Create(args);
var client = new System.Net.Http.HttpClient();
app.MapGet("/args", () => args[^1] + " " + System.Environment.GetEnvironmentVariable("HOOKED"));
app.MapGet("/", async () => await client.GetStringAsync(System.Environment.GetEnvironmentVariable("ORIGIN") + "/json?${name}"));
app.Run();
`.replace('\n', 'using Microsoft.AspNetCore.Builder;\n');
        const file = write(path.join(`my ${how}`, 'Program.cs'), code('first'));
        const nb = await runCli({ command: [dotnet, ...args, '--', '--urls', `http://127.0.0.1:${port}`, 'DOTNET_STARTUP_HOOKS=mine'], env: envOf({ DOTNET_ROLL_FORWARD: undefined }), cwd });
        const has = (name) => async () => {
          await fetch(`http://127.0.0.1:${port}/`).catch(() => {});
          return (await nb.requests()).find((call) => call.url.endsWith(name));
        };
        try {
          const call = await waitFor(has('/json?first'), { timeoutMs: 90_000, intervalMs: 300, label: `the first call\n${nb.output}` });
          assert.deepEqual(linesOf(call), ['Program.cs:5']);
          assert.ok(call.parentId);
          assert.equal(await (await fetch(`http://127.0.0.1:${port}/args`)).text(), `DOTNET_STARTUP_HOOKS=mine ${how === 'run with a hook' ? 'yes' : ''}`);
          if (how === 'run with a hook' && windows) {
            // As `dotnet watch` does it with an app that takes its time to end. Everything has to end along with it.
            const list = (await printedBy('powershell', '-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name) $($_.CommandLine)" }')).split(/\r?\n/);
            // By the port, which no other test has.
            const run = list.map((line) => /^(\d+) (\d+) (?:dotnet|web)\.exe (.*)$/i.exec(line)).filter((found) => found?.[3].includes(`127.0.0.1:${port}`));
            const outer = run.find(([, , parent]) => !run.some(([, pid]) => pid === parent));
            // `dotnet run`, the one that has our hook too, and the app.
            assert.ok(run.length >= 3 && outer, run.map(([line]) => line).join('\n'));
            process.kill(Number(outer[1]), 'SIGKILL');
            await waitFor(() => fetch(`http://127.0.0.1:${port}/args`).then(() => false, () => true), { label: 'the end of the app' });
          }
          if (how !== 'watch') return;
          // Not right away: for a file that was just built this could pass for the same change.
          await sleep(1500);
          // On macOS a change can go by unseen, with netbridge or without.
          let savedAt = 0;
          const isEdited = async () => {
            if (Date.now() - savedAt > 15_000) {
              savedAt = Date.now();
              fs.writeFileSync(file, code('edited'));
            }
            return has('/json?edited')();
          };
          await waitFor(isEdited, { timeoutMs: 60_000, intervalMs: 300, label: `a call after the change\n${nb.output}` });
        } catch (err) {
          throw new Error(`${err.message}\n${nb.output}`);
        } finally {
          await stopAll(nb.child.pid);
          await nb.exited;
        }
        assert.doesNotMatch(nb.output, /\[netbridge\] (error|the \.NET agent did not start)/);
      });
    }

    /** End a process and all that it started. `dotnet watch` leaves SIGTERM to them, and they to it. */
    async function stopAll(pid) {
      if (windows) return void (await printedBy('taskkill', '/pid', String(pid), '/t', '/f').catch(() => {}));
      const all = (await printedBy('ps', '-A', '-o', 'pid=,ppid=')).trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
      const found = [pid];
      for (const one of found) found.push(...all.filter(([, parent]) => parent === one).map(([child]) => child));
      for (const one of found.reverse()) {
        try {
          process.kill(one, 'SIGKILL');
        } catch {
          // It has ended by itself.
        }
      }
    }
  });

  it('can make many calls at the same time', async () => {
    const { stdout, stderr, calls } = await under(['storm']);
    assert.deepEqual([stdout, stderr], ['300\n', '']);
    assert.equal(new Set(calls.map((call) => call.id)).size, 300);
    for (const { url, reqBody, resBody } of calls) {
      const body = `body ${new URL(url).searchParams.get('n')}`;
      assert.deepEqual([reqBody, resBody], [body, JSON.stringify({ echoed: body })]);
    }
  });

  it('has the error of the app in the list if a server says something odd', async () => {
    const answers = {
      more: 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok, and more',
      cut: 'HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nok',
      chunks: 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\nnonsense\r\n',
      nonsense: 'hello\r\n\r\n',
      switch: 'HTTP/1.1 101 Switching Protocols\r\nupgrade: other\r\n\r\nhello',
      silent: '',
    };
    const server = net.createServer((socket) => socket.on('error', () => {}).on('data', (data) => socket.end(answers[/^GET \/(\w+)/.exec(data)?.[1]])));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const args = ['odd', String(server.address().port)];
      const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
      assert.deepEqual(run, plain);
      assert.match(plain.stdout, /^ok more none\ncut Http/);
      assert.deepEqual(calls.map((call) => [pathOf(call).slice(1), call.status, call.resBody || undefined, call.error?.split(':')[0]].filter(Boolean)), [
        ['more', 200, 'ok'],
        ['cut', 200, 'ok', calls[1].error.split(':')[0]],
        ['chunks', 200, 'ok', calls[2].error.split(':')[0]],
        ['nonsense', calls[3].error.split(':')[0]],
        ['switch', 101],
        ['silent', calls[5].error.split(':')[0]],
      ]);
    } finally {
      server.close();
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
      const own = { DOTNET_STARTUP_HOOKS: HOOK, NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' };
      const child = spawn(dotnet, [APP, 'slow', String(size)], { cwd: dir, env: { ...process.env, ...envOf(own), ...env }, stdio: 'pipe' });
      const printed = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (printed[name] += text.replaceAll('\r', '')));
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
          const { told } = collector;
          const last = (id) => told.filter((message) => message.id === id).pop().phase;
          return told.filter((message) => message.phase === 'start').map(({ id, url }) => `${new URL(url).search.slice(1)} ${last(id)}`);
        },
      };
    }

    it('has its mock rules from the first call on', async () => {
      const app = await start({ after: 400 }); // it waits for two seconds
      assert.match(await app.line(), /by a rule/);
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), ['mocked error', 'two end', 'three end']);
    });

    it('waits for them once, and tells of its calls as soon as it can', async () => {
      const app = await start();
      assert.equal(await app.line(), '200');
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      setTimeout(app.collector.answer, 500);
      await app.end();
      assert.deepEqual(app.calls(), ['mocked end', 'two end', 'three end']);
    });

    it('ends by itself if there is never an answer', async () => {
      const app = await start();
      await app.line();
      app.goOn();
      await app.line();
      await app.end();
      assert.deepEqual(app.calls(), []);
    });

    it('reaches the backend when nobody is there who could answer for that', async () => {
      const app = await start({ after: 1, rules: [{ id: 'r', enabled: true, method: '', url: '*two', response: { status: 418 } }] });
      assert.equal(await app.line(), '200');
      app.collector.refuse();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), ['mocked end', 'two end', 'three end']);
      assert.deepEqual(app.collector.told.filter((message) => message.mocked), []);
    });

    it('is not held up when nobody takes in what it tells', async () => {
      const app = await start({ after: 1 }, { size: 3_000_000, env: { NETBRIDGE_BODY_LIMIT: '4000000' } });
      assert.match(await app.line(), /by a rule/);
      app.collector.pause();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await sleep(2500);
      app.collector.resume();
      await waitFor(() => app.calls().includes('three end'), { label: 'all that there was to tell' });
      await app.end();
      assert.deepEqual(app.calls(), ['mocked error', 'two end', 'three end']);
    });
  });

  it('is told of a client whose calls are not in the list, once .NET loads that', async () => {
    const args = ['unseen', 'Grpc.Core.Api', 'Grpc.Core', 'System.Net.Http.WinHttpHandler'];
    const plain = await alone(args);
    const { calls, ...run } = await under(args, { look: async (nb) => assert.deepEqual((await nb.unseen()).sort(), args.slice(2)) });
    assert.deepEqual([run, calls.map(pathOf)], [plain, ['/json']]);
    assert.deepEqual(plain, { stdout: '{"route":"json","ok":true}\n', stderr: '', ended: 'exit code 0' });
  });

  it('goes on without netbridge when that is gone, and without its mock rules', async () => {
    const mocks = writeRules('gone.json', [{ id: 'm', url: '*mocked', response: { status: 418, headers: {}, body: '' } }]);
    const told = () => (fs.existsSync(path.join(dir, 'told')) ? fs.readFileSync(path.join(dir, 'told'), 'utf8') : '');
    // Windows ends what a program started along with it, unless that is detached.
    const start = `require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'ignore' })`;
    const nb = await runCli({ args: ['--mocks', mocks], command: [process.execPath, '-e', start, dotnet, APP, 'goesOn'], env: envOf(), cwd: dir });
    await waitFor(() => told() === '418\n', { label: 'the first call', timeoutMs: 30_000 });
    nb.child.kill('SIGKILL');
    await nb.exited;
    await sleep(50);
    write('gone', '');
    await waitFor(() => told().endsWith('at once\n'), { label: 'the calls after it' });
    assert.equal(told(), '418\n200 200 200 200 200\nat once\n');
    await nb.stop();
  });
});

describe('DOTNET_STARTUP_HOOKS', () => {
  const { dotnetHooks, hasDotnetAgent } = require('../dist/dotnet.js');
  const list = (...files) => files.join(path.delimiter);
  const ours = path.join('/new', 'agents', 'dotnet', 'netbridge-hook.dll');
  const older = path.join('/old', 'agents', 'dotnet', 'netbridge-hook.dll');
  const own = path.join('/own', 'hook.dll');

  it('has netbridge in front of those that there are', () => {
    assert.equal(dotnetHooks(ours), ours);
    assert.equal(dotnetHooks(ours, own), list(ours, own));
    assert.equal(dotnetHooks(ours, list('', own, '')), list(ours, own));
  });

  it('has only the innermost netbridge', () => {
    assert.equal(dotnetHooks(ours, list(older, own)), list(ours, own));
    assert.equal(dotnetHooks(undefined, list(older, own)), own);
    assert.equal(dotnetHooks(undefined, older), undefined);
    assert.equal(hasDotnetAgent(list(own, older)), true);
    assert.equal(hasDotnetAgent(own), false);
  });

  it('stays as it is if netbridge was built without the agent, or is in a folder that can not be in a list', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-hooks-'));
    try {
      assert.equal(dotnetAgent(home), undefined);
      const [plain, odd] = ['plain', `o${path.delimiter}dd`].map((name) => path.join(home, name));
      for (const dist of windows ? [plain] : [plain, odd]) {
        fs.mkdirSync(path.join(dist, 'agents', 'dotnet'), { recursive: true });
        fs.writeFileSync(path.join(dist, 'agents', 'dotnet', 'netbridge-hook.dll'), '');
      }
      assert.equal(dotnetAgent(plain), path.join(plain, 'agents', 'dotnet', 'netbridge-hook.dll'));
      assert.equal(dotnetAgent(odd), undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
