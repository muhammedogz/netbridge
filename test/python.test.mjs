/**
 * Apps on Python. They must not notice netbridge, and their calls have to be
 * in the list, each under the request it was made for. Without a Python on
 * this machine the tests are left out, and without a package those for it.
 * The one that NETBRIDGE_TEST_PYTHON names has to have all of them, see ci.yml.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const { grpcCodeName } = createRequire(import.meta.url)('../dist/grpc.js');
const windows = process.platform === 'win32';
const PACKAGES = ['requests', 'httpx', 'aiohttp', 'flask', 'starlette', 'uvicorn', 'anyio', 'grpc_tools'];
const given = process.env.NETBRIDGE_TEST_PYTHON;

function findPython() {
  const names = PACKAGES.map((name) => `'${name}'`).join();
  const code = `import importlib.util as u, sys; print(sys.version_info[0] * 100 + sys.version_info[1], sys.implementation.name, *[n for n in [${names}] if u.find_spec(n)])`;
  for (const command of given ? [given] : ['python3', 'python']) {
    const [version, kind, ...packages] = (spawnSync(command, ['-c', code], { encoding: 'utf8' }).stdout ?? '').trim().split(' ');
    if (Number(version) >= 308) return { command, version: Number(version), kind, packages };
  }
  return undefined;
}

const python = findPython();
const fixture = (name) => path.join(FIXTURES, 'python', name);
const CASES = fixture('cases.py');
const SOURCE = fs.readFileSync(CASES, 'utf8').split(/\r?\n/);

/** Lines without what is different each time. */
const same = (text) => text.replaceAll('\r\n', '\n').replace(/0x[0-9a-f]+/gi, '0x').replace(/\bpid=\d+/g, 'pid=');

describe('an app on Python', { skip: !python && !given && 'not installed', concurrency: 3 }, () => {
  let origin;
  let dir;
  before(async () => {
    assert.ok(python, `${given} is no Python that netbridge works with`);
    // There is no gRPC for PyPy.
    const missing = PACKAGES.filter((name) => !python.packages.includes(name) && !(name === 'grpc_tools' && python.kind === 'pypy'));
    if (given) assert.deepEqual(missing, [], 'missing packages');
    origin = await startOrigin();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-python-'));
  });
  after(async () => {
    await origin?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const write = (name, text) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  // What gRPC logs is another matter each time.
  const envOf = (env) => ({ ORIGIN: origin.url, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', GRPC_VERBOSITY: 'NONE', ...env });

  /** Run Python to its end, without netbridge. */
  async function alone(args, { env, cwd = dir } = {}) {
    const child = spawn(python.command, args, { cwd, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. `look` gets it before it stops. */
  async function under(args, { env, cwd = dir, options = [], command = [python.command, ...args], look } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd });
    try {
      const { printed } = nb;
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(printed.stderr), { timeoutMs: 100_000, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
      await look?.(nb);
      const stderr = printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
      return { stdout: same(printed.stdout), stderr: same(stderr), ended: end.exec(printed.stderr)[1], calls };
    } finally {
      await nb.stop();
    }
  }

  describe('that calls others in many ways', () => {
    let calls;
    let seen;
    const JSON_ = '{"route":"json","ok":true}';
    const GZIP = '{"route":"gzip","compressed":true}';
    const POSTED = 'POST /echo {"a": [1, "\\u00fc"]} > 200 OK {"echoed":"{\\"a\\": [1, \\"\\\\u00fc\\"]}"}';
    const SHOP = 'POST /shop.v1.Shop';
    const SHOE = '{"id":"7","name":"Shoe ü","price":{"cents":"9007199254740993","currency":"EUR"},"tags":["new","red"],"kind":"SHOE","weight":0.5,"image":"AP8=","sizes":{"m":3}}';
    const TWO = '[{"id":"1"},{"id":"2"}]';
    // The calls of each case of cases.py: what was sent, and what came of it.
    const EXPECTED = {
      http_client: ['POST /echo one > 200 OK {"echoed":"one"}', 'POST /echo two > 200 OK {"echoed":"two"}'],
      urlopen: [`GET /json > 200 OK ${JSON_}`],
      a_file: ['POST /echo from a file > 200 OK {"echoed":"from a file"}'],
      a_buffer: ['POST /echo some of it > 200 OK {"echoed":"some of it"}'],
      not_found: ['GET /nowhere > 404 Not Found'],
      refused: ['GET / > refused'],
      closed_by_the_server: ['GET /boom > closed'],
      given_up: ['GET /slow > 200 OK x cancelled'],
      no_such_program: [],
      requests_post: [POSTED],
      requests_session: [`GET /gzip > 200 OK ${GZIP}`, `GET /json > 200 OK ${JSON_}`],
      requests_refused: ['GET / > refused'],
      httpx_post: [/^POST \/echo {"a": ?\[1, ?"(ü|\\u00fc)"\]} > 200 OK {"echoed":/],
      httpx_stream: ['POST /echo two > 200 OK {"echoed":"two"}'],
      httpx_refused: ['GET / > refused'],
      httpx_async: [`GET /gzip > 200 OK ${GZIP}`, `GET /json > 200 OK ${JSON_}`],
      aiohttp_post: ['POST /echo two > 200 OK {"echoed":"two"}', POSTED],
      aiohttp_get: [`GET /gzip > 200 OK ${GZIP}`],
      aiohttp_refused: ['GET / > refused'],
      in_threads: Array(3).fill(`GET /json > 200 OK ${JSON_}`),
      to_thread: [`GET /json > 200 OK ${JSON_}`],
      anyio_thread: [`GET /json > 200 OK ${JSON_}`],
      wsgi: [...Array(2).fill(`GET /json > 200 OK ${JSON_}`), 'GET /terse > 200 {"route":"terse"}'],
      flask_app: [`GET /json > 200 OK ${JSON_}`],
      asgi: [`GET /json > 200 OK ${JSON_}`, 'GET /terse > 200 {"route":"terse"}'],
      aiohttp_web: [`GET /json > 200 OK ${JSON_}`],
      grpc_threads: [
        `${SHOP}/GetProduct {"id":"7"} > 200 OK ${SHOE}`,
        `${SHOP}/GetProduct {"id":"none"} > 200 NOT_FOUND no such product: ü`,
        `${SHOP}/GetProduct {"id":"nothing"} > 200 INTERNAL Failed to serialize response!`,
        `${SHOP}/GetProduct > INTERNAL Exception serializing request!`,
        `${SHOP}/ListProducts {} > 200 OK ${TWO}`,
        `${SHOP}/ListProducts {"id":"all"} > 200 CANCELLED Locally cancelled by application! [{"id":"1"}] cancelled`,
        `${SHOP}/Chat ${TWO} > 200 OK ${TWO}`,
        `${SHOP}/GetProduct {"id":"8"} > 200 OK ${SHOE}`,
      ],
      grpc_asyncio: [
        `${SHOP}/GetProduct {"id":"7"} > 200 OK ${SHOE}`,
        `${SHOP}/GetProduct {"id":"none"} > 200 NOT_FOUND no such product: ü`,
        `${SHOP}/GetProduct {"id":"oops"} > 200 UNKNOWN Unexpected <class 'ValueError'>: oops`,
        `${SHOP}/ListProducts {} > 200 OK ${TWO}`,
        `${SHOP}/ListProducts {"id":"all"} > 200 CANCELLED Locally cancelled by application! [{"id":"1"}] cancelled`,
        `${SHOP}/AddProducts ${TWO} > 200 ALREADY_EXISTS 2 products`,
        `${SHOP}/Chat ${TWO} > 200 OK ${TWO}`,
      ],
      grpc_half_way: [
        `${SHOP}/GetProduct {"id":"none"} > 200 INTERNAL`,
        `${SHOP}/AddProducts [{"id":"1"}] > UNKNOWN Exception iterating requests!`,
        `${SHOP}/GetProduct {"id":"7"} > 200 INTERNAL Exception deserializing response! {"1":"7"}`,
        `${SHOP}/GetProduct {"id":"8"} > 200 OK {"1":"8"}`,
        `${SHOP}/GetProduct {"id":"9"} > closed`,
      ],
      grpc_bad_metadata: [/GetProduct {"id":"7"} > (INTERNAL Invalid metadata|\w+Error: .+)$/, /GetProduct {"id":"8"} > ExecuteBatchError: .+$/],
      grpc_too_late: ['7', '8'].map((id) => `${SHOP}/GetProduct {"id":"${id}"} > DEADLINE_EXCEEDED Deadline Exceeded`),
      grpc_refused: ['7', '8'].map((id) => `${SHOP}/GetProduct {"id":"${id}"} > UNAVAILABLE refused`),
    };
    const hasGrpc = python?.packages.includes('grpc_tools');
    const caseOf = ({ source, url, reqHeaders }) => (source === 'inbound' ? null : source === 'grpc' ? reqHeaders['x-case'] : new URL(url).searchParams.get('case'));
    const told = ({ method, url, reqBody, status, statusText, grpc, resBody, cancelled, error }) => {
      const how = /refused|failed to connect/i.test(error) ? 'refused' : /closed|reset|aborted/i.test(error) ? 'closed' : error;
      const answer = grpc ? [status, grpcCodeName(grpc.code), !error && grpc.message] : [status, statusText];
      return [method, new URL(url).pathname, reqBody, '>', ...answer, resBody?.replace(/^x+$/, 'x'), cancelled && 'cancelled', how].filter(Boolean).join(' ');
    };

    before(async () => {
      const [plain, run] = await Promise.all([alone([CASES], { cwd: ROOT }), under([CASES], { cwd: ROOT })]);
      calls = run.calls;
      seen = { plain, run: { ...run, calls: undefined } };
    });

    it('sees nothing of netbridge', () => {
      assert.deepEqual(seen.run, { ...seen.plain, calls: undefined });
      assert.equal(seen.plain.ended, 'exit code 0');
    });

    it('has each call in the list', () => {
      const names = seen.plain.stdout.trim().split('\n').map((line) => line.split(' ')[0]);
      if (given) assert.deepEqual(names.filter((name) => !(name in EXPECTED)), []);
      assert.ok(names.length >= 10, seen.plain.stdout);
      for (const name of names) {
        // What a gRPC server calls is looked at below.
        const found = calls.filter((call) => caseOf(call) === name && (call.source === 'grpc') === name.startsWith('grpc')).map(told).sort();
        assert.equal(found.length, EXPECTED[name].length, `${name}: ${found.join('\n')}`);
        for (const [i, wanted] of EXPECTED[name].sort().entries()) {
          if (wanted instanceof RegExp) assert.match(found[i], wanted);
          else assert.equal(found[i], wanted, name);
        }
      }
    });

    it('has the line that each call was made from', () => {
      const lines = new Map();
      for (const call of calls.filter(caseOf)) {
        const [{ file, line, name }] = call.stack;
        assert.equal(file, 'test/fixtures/python/cases.py');
        const first = SOURCE.findIndex((text) => new RegExp(`^(async )?def ${caseOf(call)}\\(`).test(text));
        const end = SOURCE.findIndex((text, i) => i > first && /^(@case|# --|def seen_in)/.test(text));
        assert.ok(line - 1 > first && line - 1 < end, `${call.url} is from line ${line}`);
        assert.match(SOURCE[line - 1], /url\(|urlopen\(|NOBODY|shop\./);
        lines.set(caseOf(call), name);
      }
      assert.equal(lines.get('urlopen'), 'urlopen');
      // Of a function within one, its own name.
      if (lines.has('flask_app')) assert.equal(lines.get('flask_app'), 'user');
      if (lines.has('asgi')) assert.equal(lines.get('asgi'), 'second');
    });

    it('has the calls of a server under the request they were made for', () => {
      const wanted = {
        wsgi: { '/now?in=wsgi': ['/json'], '/later?in=wsgi': ['/json', '/terse'] },
        flask_app: { '/users/a%20b?in=flask': ['/json'] },
        asgi: { '/async?in=asgi': ['/json'], '/sync?in=asgi': ['/terse'] },
        aiohttp_web: { '/?in=aiohttp_web': ['/json'] },
      };
      for (const [name, requests] of Object.entries(wanted)) {
        if (!calls.some((call) => caseOf(call) === name)) continue;
        for (const [target, paths] of Object.entries(requests)) {
          const [request, ...others] = calls.filter((call) => call.source === 'inbound' && call.url.endsWith(target));
          assert.ok(request && others.length === 0, `${target}: ${others.length}`);
          assert.deepEqual([request.state, request.status, request.method], ['done', 200, 'GET'], target);
          const made = calls.filter((call) => call.parentId === request.id);
          assert.deepEqual(made.map((call) => new URL(call.url).pathname), paths, target);
          assert.ok(made.every((call) => caseOf(call) === name));
        }
      }
    });

    it('has the calls of a gRPC server under the request they were made for', { skip: !hasGrpc && 'no gRPC' }, () => {
      const requests = (name) => calls
        .filter((call) => call.source === 'inbound' && call.reqHeaders['x-case'] === name)
        .map(({ id, url, grpc, error }) => {
          const made = calls.filter((call) => call.parentId === id).map((call) => new URL(call.url).pathname);
          return [new URL(url).pathname.split('/').pop(), grpc ? grpcCodeName(grpc.code) : error, ...made].join(' ');
        });
      const gone = 'closed before the response was complete';
      const first = ['GetProduct OK /json', 'GetProduct NOT_FOUND /json'];
      const lists = ['ListProducts OK /terse /terse', `ListProducts ${gone} /terse`];
      assert.deepEqual(requests('grpc_threads'), [...first, 'GetProduct INTERNAL /json', ...lists, 'GetProduct OK /json']);
      assert.deepEqual(requests('grpc_asyncio'), [...first, 'GetProduct UNKNOWN /json', ...lists, 'AddProducts ALREADY_EXISTS /gzip']);
      assert.deepEqual(requests('grpc_too_late'), Array(2).fill(`GetProduct ${gone} /json`));
      assert.deepEqual(requests('grpc_half_way'), ['INTERNAL', 'OK', 'OK'].map((code) => `GetProduct ${code} /json`));
      // Its server has two ports, and not every version of grpcio tells which one a request came in at.
      const portsOf = (source) => calls.filter((call) => call.source === source && call.reqHeaders['x-case'] === 'grpc_half_way').map((call) => new URL(call.url).port);
      const [port] = portsOf('grpc');
      for (const seenAs of portsOf('inbound')) assert.ok(['', port].includes(seenAs), `${seenAs} and not ${port}`);
      // No request led to the call that this one is in the callback of.
      const [inCallback, ...others] = calls.filter((call) => caseOf(call) === 'grpc_threads' && call.url.includes('/gzip'));
      assert.deepEqual([inCallback.parentId, others], [undefined, []]);
    });

    it('has the metadata of gRPC calls', { skip: !hasGrpc && 'no gRPC' }, () => {
      const metadata = ({ reqHeaders, resHeaders, resTrailers }) => ({ 'x-bin': reqHeaders['x-bin'], resHeaders, resTrailers });
      for (const name of ['grpc_threads', 'grpc_asyncio']) {
        const of = calls.filter((call) => (call.source === 'grpc' || call.source === 'inbound') && call.reqHeaders['x-case'] === name);
        const [[call, missing], [request]] = ['grpc', 'inbound'].map((source) => of.filter((one) => one.source === source));
        const wanted = { 'x-bin': 'AP8=', resHeaders: { 'x-server': 'one', 'x-bin': 'AP8=' }, resTrailers: { 'x-took': '3ms' } };
        assert.deepEqual(metadata(call), wanted, name);
        assert.deepEqual(missing.resTrailers, { 'x-reason': 'unknown' }, name);
        // The ones that an asyncio server sends are not to be seen from outside.
        assert.deepEqual(metadata(request), name === 'grpc_threads' ? wanted : { ...wanted, resHeaders: undefined }, name);
      }
    });
  });

  it('is not harmed by an error in netbridge, wherever that is', async () => {
    const parts = 4;
    const runs = await Promise.all(Array.from({ length: parts }, (_, i) => under([fixture('faults.py'), String(i), String(parts)])));
    for (const { stdout, stderr, ended } of runs) {
      // A client that got no answer although there was one shows up at the server as a connection without use.
      const right = /^tried \d\d+ functions, \d+ of them are not called in the cases\n$/;
      assert.ok(right.test(stdout), `${stdout}\nconnections that the server closed: ${JSON.stringify(origin.idle)}`);
      assert.deepEqual([stderr, ended], ['', 'exit code 0']);
    }
  });

  it('gets the answers that mock rules have', async () => {
    const rules = [
      { id: 'answer', url: '*/answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: { mocked: true } } },
      { id: 'nowhere', url: 'https://nowhere.test/*', method: 'POST', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
      { id: 'refuse', url: '*/refuse*', fail: 'ECONNREFUSED' },
      { id: 'late', url: '*?late*', delayMs: 1000 },
    ];
    const file = write('mocks.json', JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));
    const { stdout, stderr, ended, calls } = await under([fixture('mocks.py')], { options: ['--mocks', file] });
    assert.deepEqual([stderr, ended], ['', 'exit code 0']);
    const errors = {
      urllib: ['URLError', 'timeout|TimeoutError'],
      requests: ['ConnectionError', 'ReadTimeout'],
      httpx: ['ConnectError', 'ReadTimeout'],
      httpx_async: ['ConnectError', 'ReadTimeout'],
      aiohttp: ['ClientConnectorError', 'ServerTimeoutError|SocketTimeoutError'],
    };
    const names = [...new Set(stdout.trim().split('\n').map((line) => line.split(' ')[0]))];
    assert.equal(names[0], 'urllib');
    for (const name of names) {
      const lines = stdout.split('\n').filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
      const wanted = [
        'answer in time 418 yes {"mocked":true}',
        'nowhere in time 200 None here',
        `refuse in time (${errors[name][0]})`,
        'late late 200 None {"echoed":"sent"}',
        `too-late in time (${errors[name][1]})`,
        'real in time 200 None {"echoed":"sent"}',
      ];
      for (const [i, line] of wanted.entries()) assert.match(lines[i], new RegExp(`^${line}$`), name);
      const mocked = calls.filter((call) => call.url.endsWith(`by=${name}`)).map((call) => [call.mocked, call.mockAction, call.status, call.reqBody]);
      const late = ['late', 'delay', 200, 'sent'];
      const tooLate = mocked.splice(4, 1)[0];
      assert.deepEqual(mocked, [
        ['answer', 'response', 418, 'sent'],
        ['nowhere', 'response', 200, 'sent'],
        ['refuse', 'fail', undefined, mocked[2][3]],
        late,
        [undefined, undefined, 200, 'sent'],
      ], name);
      assert.deepEqual(tooLate.slice(0, 2), late.slice(0, 2));
    }
  });

  it('ends the way it would without netbridge', async () => {
    const ways = {
      by_an_error: [],
      by_exit: [],
      by_a_text: [],
      at_once: [],
      by_ctrl_c: [],
      with_a_call_at_the_end: ['at-the-end', 'at-the-very-end'],
      with_a_call_that_goes_on: ['goes-on'],
      ...(windows ? { with_children: ['spawn'] } : { by_a_signal: [], by_a_crash: [], with_children: ['child', 'fork', 'forkserver', 'parent', 'spawn'] }),
    };
    const queue = Object.entries(ways);
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [way, names] = next;
        const args = [fixture('ends.py'), way];
        const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
        assert.deepEqual(run, plain, way);
        assert.deepEqual(calls.map((call) => new URL(call.url).search.slice(1)).sort(), ['before', ...names].sort(), way);
        for (const { url, status, cancelled } of calls) assert.deepEqual({ url, status, cancelled }, { url, status: 200, cancelled: url.endsWith('goes-on') ? true : undefined });
      }
    }));
  });

  it('ends without waiting for netbridge', async () => {
    const file = write('patient.py', `
import os, sys, time, urllib.request
import _netbridge.link
_netbridge.link._LONG_PATIENCE = 60
urllib.request.urlopen(os.environ['ORIGIN'] + '/json').read()
print(time.time())
`);
    const { stdout, stderr, calls } = await under([file]);
    const late = Date.now() - Number(stdout) * 1000;
    assert.deepEqual([stderr, calls.length], ['', 1]);
    assert.ok(late < 30_000, `it took ${late} ms`);
  });

  it('can talk to netbridge itself, which is not a call to show or to mock', async () => {
    const file = write('own_calls.py', `
import asyncio, importlib.util, json, os, urllib.request
port, origin = os.environ.get('NETBRIDGE_PORT'), os.environ['ORIGIN']
urls = ['http://%s:%s/api/requests?by=%s' % (host, port, name) for host in ('localhost', '127.0.0.1') for name in ('urllib', 'requests', 'httpx', 'aiohttp')]
def there(name): return importlib.util.find_spec(name)
async def get(url):
    import aiohttp
    async with aiohttp.ClientSession() as session, session.get(url) as response: return await response.json()
for url in urls:
    name = url.split('=')[1]
    if name == 'urllib': found = json.load(urllib.request.urlopen(url))
    elif not there(name): continue
    elif name == 'aiohttp': found = asyncio.run(get(url))
    else: found = getattr(__import__(name), 'get')(url).json()
    print(name, len(found))
`);
    const mocks = write('all.json', JSON.stringify([{ id: 'all', enabled: true, method: '', url: '*', fail: 'ECONNREFUSED' }]));
    const { stdout, stderr, ended, calls } = await under([file], { options: ['--mocks', mocks] });
    assert.deepEqual([stderr, ended, calls], ['', 'exit code 0', []]);
    const names = ['urllib', ...python.packages.filter((name) => ['requests', 'httpx', 'aiohttp'].includes(name))];
    assert.deepEqual(stdout.trim().split('\n'), [...names, ...names].map((name) => `${name} 0`));
  });

  it('names the clients whose calls it can\'t see', async () => {
    // They have what the real ones have in that place.
    write('lib/pycurl.py', '');
    write('lib/curl_cffi/__init__.py', '');
    write('lib/curl_cffi/curl.py', 'class Curl:\n    def perform(self, value):\n        "It does."\n        return value\n');
    write('lib/grpclib/__init__.py', '');
    write('lib/grpclib/client.py', 'class Channel:\n    def request(self): pass\n');
    write('lib/niquests/__init__.py', '');
    write('lib/niquests/adapters.py', 'class HTTPAdapter:\n    def send(self): raise ValueError("no")\nclass AsyncHTTPAdapter:\n    async def send(self): return "sent"\n');
    const file = write('unseen.py', `
import asyncio, sys
sys.path.insert(0, 'lib')
import pycurl
from curl_cffi.curl import Curl
from niquests.adapters import AsyncHTTPAdapter, HTTPAdapter
import grpclib.client
print(Curl.perform.__name__, Curl.perform.__doc__, Curl().perform(1), Curl().perform(value=2), Curl.perform.__code__.co_filename[-7:])
for _ in range(2):
    try: HTTPAdapter().send()
    except ValueError as error: print(error)
    print(asyncio.run(AsyncHTTPAdapter().send()))
`);
    const plain = await alone([file]);
    const { calls, ...run } = await under([file], { look: async (nb) => assert.deepEqual(await nb.unseen(), ['pycurl', 'curl_cffi', 'niquests']) });
    assert.deepEqual([run, calls], [plain, []]);
    assert.equal(plain.stdout, 'perform It does. 1 2 curl.py\nno\nsent\nno\nsent\n');
  });

  it('keeps its own sitecustomize and import path', async () => {
    write('own/sitecustomize.py', "print('hello from my own')\n");
    const file = write('look.py', "import sys\nprint(sys.path, sys.modules['sitecustomize'].__file__)\n");
    const env = { PYTHONPATH: path.join(dir, 'own') };
    const plain = await alone([file], { env });
    assert.match(plain.stdout, /^hello from my own\n/);
    assert.deepEqual({ ...(await under([file], { env })), calls: undefined }, { ...plain, calls: undefined });
    // These don't read PYTHONPATH, or no sitecustomize.
    for (const flag of ['-I', '-E', '-S']) {
      const { stdout, stderr, ended } = await under([flag, '-c', 'print(1)']);
      assert.deepEqual([stdout, stderr, ended], ['1\n', '', 'exit code 0'], flag);
    }
  });

  it('is captured when a script or program gives PYTHONPATH a value of its own', async () => {
    write('src/mine.py', 'import os, urllib.request\ndef call(name):\n    return urllib.request.urlopen(os.environ["ORIGIN"] + "/json?" + name).read()\n');
    write('app.py', "import sys\nimport mine\nprint('[app]', sys.argv[1], mine.call(sys.argv[1]))\n");
    write('start.cjs', `require('child_process').spawn(process.argv[2], ['app.py', 'program'], { env: { ...process.env, PYTHONPATH: 'src' }, stdio: 'inherit' });`);
    write('start.py', `
import os, subprocess, sys
own = dict(os.environ, PYTHONPATH='src')
subprocess.run([sys.executable, 'app.py', 'given'], env=own, check=True)
os.environ['PYTHONPATH'] = 'src'
subprocess.run([sys.executable, 'app.py', 'set'], check=True)
if os.name == 'posix':
    if not os.fork():
        os.execv(sys.executable, [sys.executable, 'app.py', 'execv'])
    os.wait()
    os.execve(sys.executable, [sys.executable, 'app.py', 'execve'], own)
`);
    const set = windows ? 'set PYTHONPATH=src&&' : 'PYTHONPATH=src';
    // Without a path in quotes: how those are read is another matter.
    const command = path.isAbsolute(python.command) ? 'python' : python.command;
    const PATH = [...(path.isAbsolute(python.command) ? [path.dirname(python.command)] : []), process.env.PATH].join(path.delimiter);
    write('package.json', JSON.stringify({ private: true, scripts: { dev: `${set} ${command} app.py script` } }));
    const runs = await Promise.all([
      under([], { command: ['npm', 'run', 'dev'], env: { PATH } }),
      under([], { command: [process.execPath, 'start.cjs', python.command] }),
      under(['start.py']),
    ]);
    const wanted = [['script'], ['program'], windows ? ['given', 'set'] : ['given', 'set', 'execv', 'execve']];
    for (const [i, { stdout, calls }] of runs.entries()) {
      assert.deepEqual(stdout.match(/(?<=^\[app\] )\w+(?= b'\{"route")/gm), wanted[i], stdout);
      assert.deepEqual(calls.map((call) => new URL(call.url).search), wanted[i].map((name) => `?${name}`));
      for (const { stack } of calls) assert.deepEqual(stack.map((line) => path.basename(line.file)), ['mine.py', 'app.py']);
    }
  });

  it('can make many calls at the same time', async () => {
    const file = write('storm.py', `
import os
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen
def one(i):
    return urlopen(Request(os.environ['ORIGIN'] + '/echo?n=%d' % i, b'body %d' % i)).read() == b'{"echoed":"body %d"}' % i
with ThreadPoolExecutor(16) as pool:
    print(sum(pool.map(one, range(300))))
`);
    const { stdout, calls } = await under([file]);
    assert.equal(stdout, '300\n');
    assert.equal(new Set(calls.map((call) => call.id)).size, 300);
    for (const { url, reqBody, resBody } of calls) {
      const body = `body ${new URL(url).searchParams.get('n')}`;
      assert.deepEqual([reqBody, resBody], [body, JSON.stringify({ echoed: body })]);
    }
  });

  it('has only the beginning of a long body in the list', async () => {
    const code = "import os, urllib.request; print(len(urllib.request.urlopen(os.environ['ORIGIN'] + '/echo', iter([b'x' * 1000] * 300)).read()))";
    const { stdout, stderr, calls } = await under(['-c', code], { env: { NETBRIDGE_BODY_LIMIT: '2KB' } });
    const size = 300_000 + '{"echoed":""}'.length;
    assert.deepEqual([stdout, stderr], [`${size}\n`, '']);
    const [{ reqBody, reqBodyTruncated, reqBodySize, resBody, resBodyTruncated, resBodySize }] = calls;
    assert.deepEqual([reqBody.length, reqBodyTruncated, reqBodySize], [2048, true, 300_000]);
    assert.deepEqual([resBody.length, resBodyTruncated, resBodySize], [2048, true, size]);
  });

  it('can go on in the background and close all files', { skip: process.platform === 'win32' && 'not there on Windows' }, async () => {
    const file = write('daemon.py', `
import os
import sys
from urllib.request import urlopen
def call(name):
    urlopen(os.environ['ORIGIN'] + '/json?' + name).read()
how = sys.argv[1]
call('before')
if how == 'daemon' and os.fork():
    os._exit(0)
os.closerange(3, 100)
own = [open('%s-%d' % (how, i), 'w') for i in range(6)]
call('after')
for one in own:
    one.write('mine')
    one.close()
with open(how + '-done', 'w') as done:
    done.write('yes')
`);
    for (const how of ['daemon', 'same']) {
      const nb = await runCli({ args: ['--keep-open'], command: [python.command, file, how], env: envOf(), cwd: dir });
      try {
        await waitFor(() => fs.existsSync(path.join(dir, `${how}-done`)), { label: `the end of ${how}\n${nb.output}`, timeoutMs: 30_000 });
        const calls = await nb.waitForRequests((list) => list.length === 2 && list.every(settled), `the calls of ${how}`);
        assert.deepEqual(calls.map((call) => new URL(call.url).search), ['?before', '?after']);
        for (let i = 0; i < 6; i++) assert.equal(fs.readFileSync(path.join(dir, `${how}-${i}`), 'utf8'), 'mine', how);
      } finally {
        await nb.stop();
      }
    }
  });

  it('has the names of fields even if there was too much to tell before', { skip: !python?.packages.includes('grpc_tools') && 'no gRPC' }, async () => {
    const file = write('too_much.py', `
import sys, grpc
from _netbridge import link
sys.path.append(sys.argv[1])
shop_pb2, shop_pb2_grpc = grpc.protos_and_services('shop.proto')
shop = shop_pb2_grpc.ShopStub(grpc.insecure_channel('127.0.0.1:9'))
link.rules()  # which connects
for waiting in (3 * link._MAX_UNSENT, 0):
    link._link.waiting = waiting
    try: shop.GetProduct(shop_pb2.ProductRequest(id='7'))
    except grpc.RpcError as error: print(error.code().name)
`);
    const { stdout, stderr, calls } = await under([file, FIXTURES]);
    assert.deepEqual([stdout, stderr], ['UNAVAILABLE\nUNAVAILABLE\n', '']);
    assert.deepEqual(calls.map((call) => call.reqBody), ['{"id":"7"}'], 'of the first one nothing is told');
  });

  describe('under a netbridge that is slow', { concurrency: true }, () => {
    const started = [];
    after(() => {
      for (const { child, collector } of started) {
        child.kill();
        collector.close();
      }
    });

    /** Start an app that makes a call, two more after `goOn()`, and then stays until `end()`. `line()` waits for the next line that it prints. `patience`: seconds that it waits for netbridge, if not as many as ever. */
    async function start(options, { size = 1, env, patience } = {}) {
      const file = write('slow.py', `
import os, sys, time, urllib.request
if len(sys.argv) > 2:
    import _netbridge.link
    _netbridge.link._PATIENCE = _netbridge.link._LONG_PATIENCE = float(sys.argv[2])
body = b'x' * int(sys.argv[1])
def call(name):
    try: response = urllib.request.urlopen(os.environ['ORIGIN'] + '/echo?' + name, body)
    except OSError as error: return error.reason
    return response.read() and response.status
print(call('mocked'), flush=True)
sys.stdin.readline()
start = time.monotonic()
print(call('two'), call('three'), 'late' if time.monotonic() - start > 2 else 'at once', flush=True)
sys.stdin.readline()
`);
      const collector = await startSlowCollector({ rules: [{ id: 'r', enabled: true, method: '', url: '*mocked', fail: 'by a rule' }], ...options });
      const own = { PYTHONPATH: path.join(ROOT, 'dist', 'agents', 'python'), NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' };
      const child = spawn(python.command, [file, String(size), ...(patience ? [String(patience)] : [])], { cwd: dir, env: { ...process.env, ...envOf(own), ...env }, stdio: 'pipe' });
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
      // A machine with a lot to do may be late with the answer, or with the connection.
      const app = await start({ after: 1000 }, { patience: 60 });
      assert.match(await app.line(), /\(by a rule\)$/);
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

    it('is not held up when nobody takes in what it tells', async () => {
      const app = await start({ after: 1 }, { size: 3_000_000, env: { NETBRIDGE_BODY_LIMIT: '4000000' } });
      assert.match(await app.line(), /\(by a rule\)$/);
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

  it('goes on without netbridge when that is gone, and without its mock rules', async () => {
    const file = write('goes_on.py', `
import os, time, urllib.error, urllib.request
def call():
    try: return urllib.request.urlopen(os.environ['ORIGIN'] + '/json?mocked').status
    except urllib.error.HTTPError as error: return error.code
def tell(text):
    with open('told', 'a', newline='\\n') as told: told.write('%s\\n' % text)
tell(call())
for _ in range(3000):
    if os.path.exists('gone'): break
    time.sleep(0.01)
start = time.monotonic()
tell([call() for _ in range(5)])
tell('at once' if time.monotonic() - start < 5 else 'late')
`);
    const mocks = write('gone.json', JSON.stringify([{ id: 'm', enabled: true, method: '', url: '*mocked', response: { status: 418, headers: {}, body: '' } }]));
    const told = () => (fs.existsSync(path.join(dir, 'told')) ? fs.readFileSync(path.join(dir, 'told'), 'utf8') : '');
    // Windows ends what a program started along with it, unless that is detached.
    const start = `require('child_process').spawn(process.argv[1], [process.argv[2]], { detached: true, stdio: 'ignore' })`;
    const nb = await runCli({ args: ['--mocks', mocks], command: [process.execPath, '-e', start, python.command, file], env: envOf(), cwd: dir });
    await waitFor(() => told() === '418\n', { label: 'the first call' });
    nb.child.kill('SIGKILL');
    await nb.exited;
    await sleep(50);
    write('gone', '');
    await waitFor(() => told().endsWith('at once\n'), { label: 'the calls after it' });
    assert.equal(told(), '418\n[200, 200, 200, 200, 200]\nat once\n');
    await nb.stop();
  });
});

it('the module that every Python loads can be read by old ones too', () => {
  const text = same(fs.readFileSync(path.join(ROOT, 'agents', 'python', 'sitecustomize.py'), 'latin1'));
  // Python 2 refuses a file with others, unless it names its encoding.
  assert.match(text, /^[\n -~]+$/);
});
