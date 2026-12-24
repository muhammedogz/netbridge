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
import os from 'os';
import path from 'path';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, waitFor } from './helpers.mjs';

const windows = process.platform === 'win32';
const PACKAGES = ['requests', 'httpx', 'aiohttp', 'flask', 'starlette', 'uvicorn', 'anyio'];
const given = process.env.NETBRIDGE_TEST_PYTHON;

function findPython() {
  const names = PACKAGES.map((name) => `'${name}'`).join();
  const code = `import importlib.util as u, sys; print(sys.version_info[0] * 100 + sys.version_info[1], *[n for n in [${names}] if u.find_spec(n)])`;
  for (const command of given ? [given] : ['python3', 'python']) {
    const [version, ...packages] = (spawnSync(command, ['-c', code], { encoding: 'utf8' }).stdout ?? '').trim().split(' ');
    if (Number(version) >= 308) return { command, version: Number(version), packages };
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
    if (given) assert.deepEqual(PACKAGES.filter((name) => !python.packages.includes(name)), [], 'missing packages');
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
  const envOf = (env) => ({ ORIGIN: origin.url, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', ...env });

  /** Run Python to its end, without netbridge. */
  async function alone(args, { env, cwd = dir } = {}) {
    const child = spawn(python.command, args, { cwd, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. */
  async function under(args, { env, cwd = dir, options = [], command = [python.command, ...args] } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd });
    try {
      const { printed } = nb;
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(printed.stderr), { timeoutMs: 100_000, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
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
    };
    const caseOf = (call) => new URL(call.url).searchParams.get('case');
    const told = ({ method, url, reqBody, status, statusText, resBody, cancelled, error }) => {
      const how = /refused/i.test(error) ? 'refused' : /closed|reset|aborted/i.test(error) ? 'closed' : error;
      return [method, new URL(url).pathname, reqBody, '>', status, statusText, resBody?.replace(/^x+$/, 'x'), cancelled && 'cancelled', how].filter(Boolean).join(' ');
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
        const found = calls.filter((call) => caseOf(call) === name).map(told).sort();
        assert.equal(found.length, EXPECTED[name].length, `${name}: ${found.join('\n')}`);
        for (const [i, wanted] of EXPECTED[name].entries()) {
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
        assert.match(SOURCE[line - 1], /url\(|urlopen\(|NOBODY/);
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
  });

  it('is not harmed by an error in netbridge, wherever that is', async () => {
    const parts = 4;
    const runs = await Promise.all(Array.from({ length: parts }, (_, i) => under([fixture('faults.py'), String(i), String(parts)])));
    for (const { stdout, stderr, ended } of runs) {
      assert.match(stdout, /^tried \d\d+ functions, \d+ of them are not called in the cases\n$/);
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
_netbridge.link._PATIENCE = 60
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
    const code = "import os, urllib.request; print(len(urllib.request.urlopen(os.environ['ORIGIN'] + '/echo', b'x' * 300000).read()))";
    const { stdout, stderr, calls } = await under(['-c', code], { env: { NETBRIDGE_BODY_LIMIT: '2KB' } });
    const size = 300_000 + '{"echoed":""}'.length;
    assert.deepEqual([stdout, stderr], [`${size}\n`, '']);
    const [{ reqBody, reqBodyTruncated, reqBodySize, resBody, resBodyTruncated, resBodySize }] = calls;
    assert.deepEqual([reqBody.length, reqBodyTruncated, reqBodySize], [2048, true, 300_000]);
    assert.deepEqual([resBody.length, resBodyTruncated, resBodySize], [2048, true, size]);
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
