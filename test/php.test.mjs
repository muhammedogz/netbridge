/**
 * Apps on PHP. They must not notice netbridge, and their calls have to be in the
 * list, each under the request it was made for. Without a PHP on this machine
 * that has the curl extension the tests are left out. The one that
 * NETBRIDGE_TEST_PHP names has to have it, see ci.yml. The clients are looked for
 * in the folder that Composer makes in fixtures/php, or in the one that
 * NETBRIDGE_TEST_PHP_VENDOR names. NETBRIDGE_TEST_PHP_FPM is the path of a php-fpm.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { askFpm } from './fixtures/php/fastcgi.mjs';
import { startHttp2Origin } from './http2-origin.mjs';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const { hasPhpAgent, phpCommand, phpFolders } = createRequire(import.meta.url)('../dist/php.js');
const windows = process.platform === 'win32';
const given = process.env.NETBRIDGE_TEST_PHP;
const AGENT = path.join(ROOT, 'dist', 'agents', 'php');
const fixture = (...names) => path.join(FIXTURES, 'php', ...names);
const vendor = process.env.NETBRIDGE_TEST_PHP_VENDOR ?? fixture('vendor');

function findPhp() {
  const command = given ?? 'php';
  const out = spawnSync(command, ['-r', 'echo PHP_VERSION_ID, "\\n", PHP_BINARY, "\\n", implode(",", get_loaded_extensions());'], { encoding: 'utf8' }).stdout ?? '';
  const [version, binary, extensions] = out.trim().split('\n');
  const has = (extensions ?? '').split(',');
  return Number(version) >= 80000 && has.includes('curl') && has.includes('tokenizer') ? { command: binary, version: Number(version), has } : undefined;
}

const php = findPhp();
const has = (extension) => php?.has.includes(extension) ?? false;
const hasHttp2 = has('curl') && spawnSync(php.command, ['-r', 'echo curl_version()["features"] & CURL_VERSION_HTTP2 ? "yes" : "no";'], { encoding: 'utf8' }).stdout === 'yes';
/** The php-fpm of the same version. */
const fpm = !windows && php && process.env.NETBRIDGE_TEST_PHP_FPM;

/**
 * Where PHP can't open a file by its number, the agent includes the main script,
 * and there is one more line in a stack trace: see Script.php. Some builds can't,
 * and none can on Windows.
 */
const hasLine = php !== undefined && (windows || php.version >= 80700 || spawnSync(php.command, ['-r', 'echo @fopen("php://fd/1", "w") ? "yes" : "no";'], { encoding: 'utf8' }).stdout !== 'yes');
const withoutLine = (text) => (hasLine ? text.replace(/^#\d+ .*\bprepend\.php\(\d+\): require\(.*\)\n/gm, '').replace(/^#\d+ /gm, '# ') : text);

/** A folder with settings, next to those that load the extensions of many a PHP. */
const scan = (folder) => `${process.env.PHP_INI_SCAN_DIR ?? ''}${path.delimiter}${folder}`;

/** Text without what is different each time, such as the times in what Xdebug prints. */
const same = (text) => withoutLine(text.replaceAll('\r\n', '\n')).replace(/^ +\d+\.\d+ +\d+ +(\d+\. )/gm, '$1').replace(/[A-Z][a-z]{2} [A-Z][a-z]{2} +\d+ [\d:]+ \d{4}/g, 'now');

/** See ruby.test.mjs. */
// Below those that the system gives to whoever asks for any port, as netbridge does here.
let nextPort = 30_000 + (process.pid % 250) * 10;
const freePort = () =>
  new Promise((resolve) => {
    const port = nextPort++;
    const server = net.createServer().on('error', () => resolve(freePort()));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });

const pathOf = (call) => new URL(call.url).pathname;
const queryOf = (call) => new URL(call.url).search.slice(1);

describe('an app on PHP', { skip: !php && !given && 'not installed', concurrency: 3 }, () => {
  let origin;
  let dir;
  let asGiven;
  before(async () => {
    assert.ok(php, `${given} is no PHP that netbridge works with`);
    if (given) assert.ok(fs.existsSync(vendor), 'the clients are missing');
    origin = await startOrigin();
    // PHP takes no `~` in a setting without quotes, and the folder on Windows in CI is C:\Users\RUNNER~1.
    asGiven = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-php-'));
    dir = fs.realpathSync.native(asGiven);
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
  const envOf = (env) => ({ ORIGIN: origin.url, PHP_VENDOR: vendor, ...env });
  /** What netbridge gives to PHP, for a collector that listens at this port. */
  const envForAgent = (port, agent = AGENT) => ({
    PHP_INI_SCAN_DIR: phpFolders(path.join(agent, 'ini'), process.env.PHP_INI_SCAN_DIR), NETBRIDGE_PORT: String(port), NETBRIDGE_TOKEN: 'x',
    NETBRIDGE_PHP_PREPEND: path.join(agent, 'prepend.php'), NETBRIDGE_PHP_APPEND: path.join(agent, 'append.php'), NETBRIDGE_PHP_CACHE: path.join(dir, `cache-${port}`),
  });
  const rulesIn = (name, rules) => write(name, JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));

  /** Run PHP to its end, without netbridge. */
  async function alone(args, { env, cwd = dir } = {}) {
    const child = spawn(php.command, args, { cwd, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. `look` gets it before it stops. */
  async function under(args, { env, cwd = dir, options = [], command = [php.command, ...args], look } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd });
    try {
      const { printed } = nb;
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(printed.stderr), { timeoutMs: 60_000, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
      await look?.(nb);
      const stderr = printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
      return { stdout: same(printed.stdout), stderr: same(stderr), ended: end.exec(printed.stderr)[1], calls };
    } finally {
      await nb.stop();
    }
  }

  /** Start `php -S`, with netbridge or without. */
  async function serve(args, { isPlain = false, env, cwd = dir, options = [] } = {}) {
    const port = await freePort();
    const command = [php.command, '-S', `127.0.0.1:${port}`, ...args];
    const all = envOf(env);
    const nb = isPlain ? undefined : await runCli({ args: options, command, env: all, cwd });
    const child = nb?.child ?? spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...all }, stdio: ['ignore', 'ignore', 'pipe'] });
    if (!nb) child.stderr.resume();
    const ask = async (name) => {
      const res = await fetch(`http://127.0.0.1:${port}${name}`);
      const headers = [...res.headers].filter(([header]) => header !== 'date' && header !== 'host');
      return { status: res.status, headers, body: (await res.text()).replaceAll(String(port), '<port>') };
    };
    await waitFor(() => ask('/a.txt'), { label: 'the server' });
    const stop = async () => {
      if (nb) await nb.stop();
      else child.kill();
    };
    return { port, nb, ask, stop };
  }

  /** `POST /echo ü > 200 OK {"echoed":"ü"}` */
  const told = ({ method, url, reqBody, status, statusText, resBody, cancelled, error }) =>
    [method, new URL(url).pathname, reqBody, '>', status, statusText, resBody?.replace(/^(x+|b+)$/, (all) => all[0]), cancelled && 'cancelled', error].filter(Boolean).join(' ');

  /** Compare the calls of each case with the ones it should have. */
  function compare(calls, expected, names) {
    for (const name of names) {
      const found = calls.filter((call) => new URL(call.url).searchParams.get('case') === name).map(told);
      const missing = expected[name].filter((wanted) => {
        const i = wanted instanceof RegExp ? found.findIndex((one) => wanted.test(one)) : found.indexOf(wanted);
        if (i >= 0) found.splice(i, 1);
        return i < 0;
      });
      assert.deepEqual({ missing, others: found }, { missing: [], others: [] }, name);
    }
  }

  const JSON_ = 'GET /json > 200 OK {"route":"json","ok":true}';
  const GZIP = 'GET /gzip > 200 OK {"route":"gzip","compressed":true}';
  const echo = (body, method = 'POST') => `${method} /echo ${body} > 200 OK ${JSON.stringify({ echoed: body })}`;
  // Newer versions of libcurl don't tell of the body if they follow a redirect.
  const MOVED = /^GET \/moved > 302 Found( it is somewhere else)?( cancelled)?$/;
  const REFUSED = /^GET \/ > (Failed to connect|Connection refused|.*connect)/i;

  describe('that calls others in many ways', () => {
    const EXPECTED = {
      plain: [JSON_], to_the_output: [JSON_], with_headers: [JSON_], headers_to_the_output: [JSON_], by_an_alias: [],
      post: [echo('ü')], put: [echo('{"a":1}', 'PUT')],
      form: [/^POST \/echo -+\w+\r\nContent-Disposition: form-data; name="a"\r\n\r\nü\r\n.*filename="u.txt"\r\nContent-Type: text\/plain\r\n\r\nfrom a file\n\r\n-+\w+--\r\n > 200 OK/s],
      upload: [echo('from a file\n', 'PUT')], upload_by_function: [echo('one two', 'PUT')],
      head: ['HEAD /json > 200 OK'], gzip: [GZIP], gzip_as_it_is: [GZIP], big: ['GET /big > 200 OK b'], to_a_file: [JSON_],
      functions_of_a_class: [JSON_], redirect: [MOVED, JSON_], not_found: ['GET /nowhere > 404 Not Found'], header_out: [JSON_],
      refused: [REFUSED], closed: ['GET /boom > Empty reply from server'], too_slow: [/^GET \/slow > 200 OK .*timed out/],
      // The headers may have come in with the body.
      given_up: [/^GET \/json > 200 OK .*(cancelled)?$/], a_bug_in_a_function: ['GET /json > LogicException: a bug of the app'],
      used_twice: [JSON_, echo('two')], copied_and_reset: [JSON_, JSON_, 'GET /terse > 200 {"route":"terse"}'], named: [JSON_], wrong: [],
      multi: ['GET /slow-ish > 200 OK ok', JSON_, 'GET /boom > Empty reply from server'], multi_without_asking: [JSON_],
      contents: [JSON_], contents_post: [echo('ü')], contents_not_found: ['GET /nowhere > 404 Not Found'], contents_ignore_errors: ['GET /nowhere > 404 Not Found'],
      contents_redirect: [MOVED, JSON_], contents_refused: [windows ? 'GET / > No connection could be made because the target machine actively refused it' : 'GET / > Connection refused'], contents_of_a_file: [],
      opened: [JSON_], opened_and_closed: ['GET /slow > 200 OK x cancelled'], lines: [JSON_], copied: ['GET /json > 200 OK'], read: ['GET /json > 200 OK'], only_headers: ['GET /json > 200 OK'],
    };
    const CASES = fixture('cases.php');
    const SOURCE = fs.readFileSync(CASES, 'utf8').split(/\r?\n/);
    let seen;
    before(async () => {
      seen = await Promise.all([alone([CASES], { cwd: ROOT }), under([CASES], { cwd: ROOT })]);
    });

    it('sees nothing of netbridge', () => {
      const [plain, { calls: _, ...run }] = seen;
      assert.deepEqual(run, plain);
      assert.equal(plain.ended, 'exit code 0');
      assert.doesNotMatch(plain.stdout, /Fatal/);
    });

    it('has each call in the list', () => {
      const names = seen[0].stdout.split('\n').map((line) => /^(\w+) /.exec(line)?.[1]).filter((name) => name in EXPECTED);
      assert.deepEqual(names, Object.keys(EXPECTED).sort((a, b) => names.indexOf(a) - names.indexOf(b)));
      compare(seen[1].calls, EXPECTED, names);
    });

    it('has the line that each call was made from', () => {
      for (const call of seen[1].calls) {
        const [{ file, line }] = call.stack;
        assert.equal(file, 'test/fixtures/php/cases.php');
        // Up to PHP 8.1 it is the last line of a call that has many.
        assert.match(SOURCE.slice(line - (php.version < 80200 ? 8 : 1), line).join('\n'), /curl_exec|curl_multi_add_handle|file_get_contents|fopen|file\(|copy\(|readfile|get_headers/, `${call.url} is from line ${line}`);
      }
      const [{ name }] = seen[1].calls.find((call) => call.url.includes('functions_of_a_class')).stack;
      assert.equal(name, 'Client::get');
    });

    it('has the headers as they went out', () => {
      const headers = seen[1].calls.find((call) => call.url.includes('case=post')).reqHeaders;
      assert.deepEqual([headers['x-shop'], headers['content-type'], headers['content-length'], headers.accept], ['1', 'text/plain', '2', '*/*']);
    });
  });

  it('has the calls that Guzzle and Symfony make', { skip: !fs.existsSync(vendor) && 'not installed' }, async () => {
    const all = [JSON_, echo('{"a":"\\u00fc"}'), MOVED, JSON_, GZIP, 'GET /nowhere > 404 Not Found', 'GET /slow > 200 OK x'];
    const expected = {
      guzzle: [...all, REFUSED],
      guzzle_at_once: ['GET /slow-ish > 200 OK ok', JSON_],
      guzzle_with_streams: [JSON_, echo('ü')],
      symfony: [...all, 'GET /slow-ish > 200 OK ok', REFUSED],
      symfony_native: [...all, 'GET /slow-ish > 200 OK ok', 'GET / > the error handler of the app has thrown an exception for it'],
    };
    const [plain, { calls, ...run }] = await Promise.all([alone([fixture('clients.php')]), under([fixture('clients.php')])]);
    assert.deepEqual(run, plain);
    assert.deepEqual(plain.stdout.trim().split('\n').map((line) => line.split(' ')[0]), Object.keys(expected));
    compare(calls, expected, Object.keys(expected));
    for (const { url, stack } of calls) assert.match(stack[0].file, /clients\.php$/, url);
  });

  for (const [name, args] of [['a folder', []], ['a router script', ['router.php']]]) {
    it(`has its calls under the requests on a server with ${name}`, async () => {
      const cwd = fixture('web');
      const [plain, app] = await Promise.all([serve(args, { cwd, isPlain: true }), serve(args, { cwd })]);
      try {
        // Up to PHP 8.3 a router script has one more line in its stack traces.
        const without = (answer) => ({ ...answer, body: answer.body.replace(/#1 [^\n]*router\.php\(\d+\): require\([^\n]*\n#2/, '#1') });
        const paths = ['/', '/x?direct', '/none', '/a.txt', '/fatal'];
        const wanted = [];
        for (const one of paths) {
          const answer = await plain.ask(one);
          assert.deepEqual(without(await app.ask(one)), answer, one);
          if (!['/none', '/a.txt'].includes(one)) wanted.push([one.split('?')[0], answer.status, new Map(answer.headers).get('x-shop')]);
        }
        const list = await app.nb.waitForRequests((calls) => calls.length === 10 && calls.every(settled));
        const inbound = list.filter((call) => call.source === 'inbound');
        assert.deepEqual(inbound.map((call) => [new URL(call.url).pathname, call.status, call.resHeaders['x-shop']]).sort(), wanted.sort());
        for (const { id, url } of inbound) {
          const calls = list.filter((call) => call.parentId === id);
          assert.equal(calls.length, url.endsWith('fatal') ? 1 : 3);
          for (const call of calls) {
            assert.ok(call.url.includes(`for=${url.replace(/^http:\/\/[^/]*/, '')}`));
            assert.match(call.stack[0].file, /index\.php$/);
          }
        }
        const { ports } = await (await fetch(`${app.nb.base}/api/health`)).json();
        assert.deepEqual(ports, [app.port]);
      } finally {
        await Promise.all([plain.stop(), app.stop()]);
      }
    });
  }

  it('has the calls that go over HTTP/2', { skip: !hasHttp2 && 'not in this libcurl' }, async () => {
    const file = write('http2.php', `<?php
foreach (['json', 'echo', 'gzip', 'trailers', 'empty', 'refused', 'torn', 'json?mocked'] as $path) {
    $ch = curl_init(getenv('ORIGIN2') . "/$path");
    curl_setopt_array($ch, [CURLOPT_HTTP_VERSION => 5, CURLOPT_RETURNTRANSFER => true, CURLOPT_ENCODING => '', CURLOPT_HTTPHEADER => ['x-id: 7']]);
    if ($path === 'echo') curl_setopt($ch, CURLOPT_POSTFIELDS, 'sent');
    echo $path, ' ', json_encode([curl_exec($ch), curl_errno($ch), curl_getinfo($ch, CURLINFO_RESPONSE_CODE)]), PHP_EOL;
}`);
    const origin2 = await startHttp2Origin();
    try {
      const env = { ORIGIN2: origin2.url };
      const [plain, { calls, ...run }] = await Promise.all([alone([file], { env }), under([file], { env })]);
      assert.deepEqual(run, plain);
      const seen = calls.filter((call) => !call.url.endsWith('mocked')).map((call) => [call.http2 ?? false, pathOf(call), call.status, call.reqBody ?? '', call.resBody ?? '', Boolean(call.error)]);
      assert.deepEqual(seen, [
        [true, '/json', 200, '', '{"from":"origin"}', false], [true, '/echo', 201, 'sent', '["POST","7","sent"]', false], [true, '/gzip', 200, '', 'unpacked', false],
        [true, '/trailers', 200, '', 'with trailers', false], [true, '/empty', 204, '', '', false], [false, '/refused', undefined, '', '', true], // PHP throws away what has come in if curl_exec() is to return it and the rest is missing.
        [true, '/torn', 200, '', '', true],
      ]);
      const rules = rulesIn('http2.json', [{ id: 'mocked', url: '*mocked', response: { status: 202, headers: {}, body: 'made up' } }]);
      const { stdout } = await under([file], { env, options: ['--mocks', rules] });
      assert.match(stdout, /^json\?mocked \["made up",0,202\]$/m);
    } finally {
      await origin2.close();
    }
  });

  it('has its calls under the requests that php-fpm gets', { skip: !fpm && 'not installed' }, async () => {
    const script = fixture('web', 'index.php');
    const command = async () => {
      const port = await freePort();
      const settings = write(`fpm-${port}.conf`, `[global]\nerror_log=${path.join(dir, `fpm-${port}.log`)}\n[www]\nlisten=127.0.0.1:${port}\npm=static\npm.max_children=2\nenv[ORIGIN]=${origin.url}\n`);
      return { port, command: [fpm, '-F', '-y', settings] };
    };
    const [one, two] = [await command(), await command()];
    const plain = spawn(one.command[0], one.command.slice(1), { stdio: 'ignore' });
    const nb = await runCli({ command: two.command, env: {} });
    try {
      for (const { port } of [one, two]) await waitFor(() => askFpm(port, script, '/none'), { label: 'php-fpm' });
      // It has the main script open where we can't get at it, so there is one more line in a stack trace.
      const without = (text) => same(text).replace(/^#\d+ .*\bprepend\.php\(\d+\): require\(.*\)\n/gm, '').replace(/^#\d+ /gm, '# ');
      for (const uri of ['/', '/fatal']) assert.equal(without(await askFpm(two.port, script, uri)), without(await askFpm(one.port, script, uri)), uri);
      const list = await nb.waitForRequests((calls) => calls.length === 6 && calls.every(settled));
      const inbound = list.filter((call) => call.source === 'inbound');
      assert.deepEqual(inbound.map(({ id, url }) => [url, list.filter((call) => call.parentId === id).length]).sort(), [['http://shop.test/', 3], ['http://shop.test/fatal', 1]]);
    } finally {
      plain.kill();
      await nb.stop();
    }
  });

  it('gets the answers that mock rules have', async () => {
    const file = rulesIn('mocks.json', [
      { id: 'answer', url: '*/echo?answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: { mocked: true } } },
      { id: 'nowhere', url: 'https://nowhere.test/*', method: 'POST', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
      { id: 'refuse', url: '*?refuse*', fail: 'ECONNREFUSED' },
      { id: 'late', url: '*?a=late*', delayMs: 1000 },
    ]);
    const { stdout, stderr, ended, calls } = await under([fixture('mocks.php')], { options: ['--mocks', file] });
    assert.deepEqual([stderr, ended], ['', 'exit code 0']);
    const errors = { by_curl: ['7 Connection refused (ECONNREFUSED)', '28 too late'], by_multi: ['7 Connection refused (ECONNREFUSED)', '28 too late'], by_contents: ['refused', 'too late'] };
    const lines = Object.entries(errors).flatMap(([by, [refused, late]]) => [
      `${by} answer 418 yes {"mocked":true}`, `${by} nowhere 200 none here`, `${by} refuse ${refused}`,
      `${by} late 200 none {"echoed":"sent"}`, `${by} too-late ${late}`, `${by} real 200 none {"echoed":"sent"}`,
    ]);
    assert.deepEqual(stdout.trim().split('\n'), lines);
    for (const by of Object.keys(errors)) {
      const mine = calls.filter((call) => call.url.includes(`by=${by}`)).map((call) => [new URL(call.url).searchParams.get('is'), call.mocked, call.mockAction, call.status, call.reqBody]);
      const [tooLate] = mine.splice(4, 1);
      assert.deepEqual(tooLate.slice(0, 3), ['too-late', 'late', 'delay'], by);
      assert.deepEqual(mine, [
        ['answer', 'answer', 'response', 418, 'sent'], ['nowhere', 'nowhere', 'response', 200, 'sent'], ['refuse', 'refuse', 'fail', undefined, 'sent'],
        ['late', 'late', 'delay', 200, 'sent'], ['real', undefined, undefined, 200, 'sent'],
      ], by);
      const { durationMs } = calls.find((call) => call.url.includes(`by=${by}&is=late`));
      assert.ok(durationMs >= 1000, `${by}: ${durationMs} ms`);
    }
  });

  it('ends the way it would without netbridge', async () => {
    const ways = {
      by_an_error: [], by_exit: [], by_a_text: [], by_a_fatal_error: [], with_calls_at_the_end: ['destructor', 'last', 'shutdown'],
      with_an_open_stream: ['open'], with_a_program: ['before'], with_a_clean_environment: ['before'],
      ...(has('pcntl') && has('posix') && { by_a_signal: [], with_a_handler: ['again'], with_children: ['after', 'child', 'parent'] }),
    };
    for (const [way, names] of Object.entries(ways)) {
      const args = [fixture('ends.php'), way];
      const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
      assert.deepEqual(run, plain, way);
      const queries = calls.map(queryOf).sort();
      assert.deepEqual(way === 'with_a_handler' ? [...new Set(queries)].sort() : queries, ['before', ...names].sort(), way);
      const strange = calls.filter((call) => call.status !== 200 && queryOf(call) !== 'again');
      assert.deepEqual(strange, [], way);
    }
  });

  it('leaves nothing for a run without netbridge in the cache of opcache', { skip: !has('Zend OPcache') && 'not installed' }, async () => {
    write('cached/index.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json"), require "lib.php";');
    write('cached/lib.php', '<?php return strlen(file_get_contents(__FILE__));');
    write('cached/a.txt', '');
    fs.mkdirSync(path.join(dir, 'kept'));
    for (const more of [[], ['-d', `opcache.file_cache=${path.join(dir, 'kept')}`]]) {
      const options = ['-d', 'opcache.enable=1', '-d', 'opcache.validate_timestamps=0', '-d', 'opcache.file_update_protection=0', ...more, '-t', path.join(dir, 'cached')];
      const app = await serve(options);
      try {
        for (let i = 0; i < 3; i++) assert.equal((await app.ask('/index.php')).body, '{"route":"json","ok":true}49');
        // Had the cache kept what the first request got, there would be calls either way. Had it kept the original, there would be one.
        assert.equal((await app.nb.waitForRequests((calls) => calls.length === 6)).length, 6);
      } finally {
        await app.stop();
      }
    }
    const files = fs.readdirSync(path.join(dir, 'kept'), { recursive: true }).map(String).filter((name) => /cached/.test(name) && name.endsWith('.bin'));
    assert.deepEqual(files, []);
  });

  it('is the new code after a file has changed', async () => {
    const code = (name) => `<?php echo '${name} ', strlen(file_get_contents(getenv('ORIGIN') . '/json?${name}'));`;
    write('changing/a.txt', '');
    const file = write('changing/index.php', code('one'));
    const app = await serve(['-t', path.join(dir, 'changing')]);
    try {
      assert.equal((await app.ask('/')).body, 'one 26');
      await sleep(3100); // from now on it is kept
      assert.equal((await app.ask('/')).body, 'one 26');
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, code('two'));
      // Windows has no other time that would tell of it.
      if (!windows) fs.utimesSync(file, atime, mtime);
      assert.equal((await app.ask('/')).body, 'two 26');
      const calls = await app.nb.waitForRequests((list) => list.length === 6);
      assert.deepEqual(calls.filter((call) => call.source !== 'inbound').map(queryOf).sort(), ['one', 'one', 'two']);
    } finally {
      await app.stop();
    }
  });

  it('runs the files that its own settings name', async () => {
    write('own/a.ini', `auto_prepend_file="${write('own/before.php', '<?php echo "before ", file_get_contents(getenv("ORIGIN") . "/json?before"), PHP_EOL;')}"\nauto_append_file=${write('own/behind.php', '<?php echo "behind", PHP_EOL;')}`);
    const file = write('own.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json?own"), PHP_EOL; if (isset($argv[1])) exit("out");');
    const env = { PHP_INI_SCAN_DIR: scan(path.join(dir, 'own')) };
    for (const args of [[file], [file, 'exit']]) {
      const [plain, { calls, ...run }] = await Promise.all([alone(args, { env }), under(args, { env })]);
      assert.match(plain.stdout, /^before/);
      assert.deepEqual(run, plain);
      assert.deepEqual(calls.map(queryOf), ['before', 'own']);
    }
  });

  it('has netbridge in it when a script of npm names other settings', async () => {
    write('script/a.ini', 'precision=5');
    const file = write('script/app.php', '<?php echo 1 / 3, file_get_contents(getenv("ORIGIN") . "/json");');
    const folders = scan(path.dirname(file));
    const script = windows ? `set PHP_INI_SCAN_DIR=${folders}&& "${php.command}" "${file}"` : `PHP_INI_SCAN_DIR='${folders}' '${php.command}' '${file}'`;
    const runner = `require('child_process').spawn(process.argv[1], { shell: true, stdio: 'inherit' })`;
    const { stdout, calls } = await under([], { command: [process.execPath, '-e', runner, script] });
    assert.deepEqual([stdout, calls.length], ['0.33333{"route":"json","ok":true}', 1]);
  });

  it('runs all the files that its command line names', async () => {
    const [before, behind] = ['ahead', 'after'].map((name) => write(`line/${name}.php`, `<?php echo '${name}', PHP_EOL;`));
    const file = write('line/index.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json"), PHP_EOL;');
    const ways = [['-d', `auto_append_file=${behind}`], ['-d', `auto_prepend_file=${before}`], ['-d', `auto_prepend_file=${before}`, '-d', `auto_append_file=${behind}`], ['-n']];
    for (const [i, options] of ways.entries()) {
      const [plain, { calls, ...run }] = await Promise.all([alone([...options, file]), under([...options, file])]);
      assert.match(plain.stdout, /"ok":true/);
      assert.deepEqual(run, plain, options.join(' '));
      // Without our auto_prepend_file we aren't there.
      assert.equal(calls.length, i === 0 ? 1 : 0, options.join(' '));
    }
  });

  it('runs without netbridge where PHP may not open its files', async () => {
    const file = write('closed/index.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json");');
    const folder = path.dirname(file);
    for (const [folders, count] of [[folder, 0], [[folder, ROOT].join(path.delimiter), 1]]) {
      // In the setting a `;` begins a comment.
      const args = ['-d', `open_basedir=${windows ? `"${folders}"` : folders}`, file];
      const [plain, { calls, stderr, ...run }] = await Promise.all([alone(args), under(args)]);
      assert.deepEqual([run.stdout, run.ended, calls.length], ['{"route":"json","ok":true}', plain.ended, count]);
      assert.equal(/open_basedir, so calls/.test(stderr), count === 0);
    }
    write('closed-ini/a.ini', `open_basedir=${folder}`);
    const env = { PHP_INI_SCAN_DIR: scan(path.join(dir, 'closed-ini')) };
    const { stdout, calls } = await under([file], { env });
    assert.deepEqual([stdout, calls], ['{"route":"json","ok":true}', []]);
  });

  it('can be written in any way that PHP takes', async () => {
    const ways = {
      names: `namespace A; class file { const INCLUDE = 1; function include($x) { return $x; } static function fopen($x) { return $x; } function &file($x) { return $x; } }
        $a = new file(); echo $a->include('x'), $a?->file('y'), file::fopen('z'), file::INCLUDE; function curl_exec($x) { return "mine $x"; } echo curl_exec('q'), \\function_exists('curl_exec') ? 1 : 0;`,
      texts: `$a = ['k' => 'v']; echo "curl_exec($a[k]) {$a['k']}) (", 'fopen("x")', <<<X
          include 'nothing'; file({$a['k']}) (
          X, "\${a['k']}"; # require 'x';
        echo __LINE__; /* file( */ echo implode(',', array_map('file_get_contents', []));
        ?>(#[<?php echo strlen(file_get_contents(__DIR__ . '/url.txt'));`,
      attributes: `#[Attribute] class File { function __construct(public $x = '', public $y = []) {} }
        #[Attribute] class Copy extends File {}
        class Form { #[File('1024k', ['a' => [1]]), Copy(y: [2])] public $upload; #[\\File] function f(#[Copy('p')] $x) { return strlen(file_get_contents(__DIR__ . '/url.txt')); } }
        foreach ((new ReflectionProperty('Form', 'upload'))->getAttributes() as $one) echo json_encode($one->newInstance()); echo (new Form())->f(1);`,
      ...(php?.version >= 80600 && {
        partial: `$f = file_get_contents(?, length: 5); echo $f(__FILE__); $g = copy(?, '/dev/null'); var_dump($g(__FILE__)); $h = proc_open(?, ?, ...); echo get_class($h);
          echo strlen(file_get_contents((trim(?))(__DIR__ . '/url.txt')));`,
      }),
      includes: `$x = require 'part.php'; echo $x['a'], (include('part.php'))['b'], (@include 'none.php') === false ? 'no' : 'yes', include_once __DIR__ . '/part.php', require_once './part.php';
        echo true ? (include 'part.php')['a'] : 1; foreach (require 'part.php' as $v) echo $v; echo json_encode([require 'part.php', 'k' => include 'part.php']); echo json_encode(get_included_files()); return 5;`,
      halts: `echo file_get_contents(__FILE__, false, null, __COMPILER_HALT_OFFSET__); __halt_compiler(); the rest`,
      nested: `echo strlen(file_get_contents(trim(file_get_contents(__DIR__ . '/url.txt')))), count(file(__DIR__ . '/url.txt', )), (fn() => file_get_contents(__DIR__ . '/empty.txt'))();`,
      fails: `function f() { return include 'missing.php'; } echo json_encode(f()); require 'broken.php';`,
      reads: `$f = fopen(__FILE__, 'r'); fgets($f); echo ftell($f), get_resource_type($f), fclose($f), json_encode(error_get_last()), json_encode(array_keys($GLOBALS));`,
    };
    write('ways/part.php', "<?php return ['a' => basename(__FILE__) . __LINE__, 'b' => count(array_filter(debug_backtrace(), fn ($from) => basename($from['file']) !== 'prepend.php'))];");
    write('ways/broken.php', '<?php function (');
    write('ways/url.txt', `${origin.url}/json\n`);
    write('ways/empty.txt', '');
    const cwd = path.join(dir, 'ways');
    await Promise.all(Object.entries(ways).map(async ([way, code]) => {
      const file = write(`ways/${way}.php`, `<?php\n${code}`);
      const [plain, { calls, ...run }] = await Promise.all([alone([file], { cwd }), under([file], { cwd })]);
      assert.deepEqual(run, plain, way);
      assert.equal(calls.length, way === 'nested' ? 1 : 0, way);
      if (way !== 'fails') assert.equal(plain.ended, 'exit code 0', plain.stdout);
    }));
  });

  it('has functions of its own with the names of those of PHP', async () => {
    write('own-names/other.php', "<?php namespace App; function file_get_contents(string $url) { return \"mine $url\"; }");
    write('own-names/safe.php', '<?php namespace Safe; function file_get_contents($url) { return \\file_get_contents($url); } function copy(array $a, &$b) { $b = $a; } function fopen(&$x) { $x = 1; }');
    const file = write('own-names/index.php', `<?php
namespace App;
use function Safe\\fopen, strlen as readfile;
use function Safe\\{copy as get_headers};
use function curl_init;
function copy(array $from, array &$to): void { $to = $from; }
function file(&$made) { $made = 'x'; }
require 'safe.php';
require 'other.php';
$to = []; copy([1, 2], $to); file($new); fopen($opened); get_headers([3], $headers);
echo json_encode([$to, $new, $opened, $headers, readfile('four'), file_get_contents(getenv('ORIGIN') . '/json?mine')]);
echo \\file_get_contents(getenv('ORIGIN') . '/json?global'), \\Safe\\file_get_contents(getenv('ORIGIN') . '/json?safe');
$ch = curl_init(getenv('ORIGIN') . '/json?curl'); curl_exec($ch);`);
    const cwd = path.dirname(file);
    const [plain, { calls, ...run }] = await Promise.all([alone([file], { cwd }), under([file], { cwd, options: ['--mocks', rulesIn('mine.json', [{ id: 'mine', url: '*mine', fail: 'ECONNREFUSED' }])] })]);
    assert.match(plain.stdout, /^\[\[1,2\],"x",1,\[3\],4,"mine http/);
    assert.deepEqual(run, plain);
    assert.deepEqual(calls.map(queryOf), ['global', 'safe', 'curl']);
  });

  it('is told of a client whose calls are not in the list, once it uses that', async () => {
    const classes = {
      'Amp\\Http\\Client\\Request': 'amphp/http-client/src/Request.php', 'Amp\\Http\\Client\\Response': 'amphp/http-client/src/Response.php',
      'React\\Http\\Io\\ClientRequestStream': 'react/http/src/Io/ClientRequestStream.php', 'Grpc\\AbstractCall': 'grpc/grpc/src/lib/AbstractCall.php', 'Other\\Request': 'other/src/Request.php',
    };
    for (const [name, file] of Object.entries(classes)) write(`unseen/vendor/${file}`, `<?php namespace ${name.replace(/\\\w+$/, '')}; class ${/\w+$/.exec(name)} { public string $line = __FILE__ . __LINE__; }`);
    const start = `<?php
namespace App;
use SoapClient;
spl_autoload_register(static function ($name) { if ($file = [${Object.entries(classes).map(([name, file]) => `'${name}' => '${file}'`)}][$name] ?? null) require __DIR__ . "/vendor/$file"; });
if (!class_exists('SoapClient')) require 'soap.php';
class Shop {
  public static $one; private $two;
  function open() { self::$one = new SoapClient(null, ['location' => 'http://127.0.0.1:9', 'uri' => 'a']); $this->two ??= new \\SoapClient(null, ['location' => 'http://127.0.0.1:9', 'uri' => trim(')')]); return new SoapClient(null, ['location' => 'x', 'uri' => 'y']); }
  function fail() { try { return new SoapClient(...[]); } catch (\\Throwable $error) { return get_class($error) . $error->getLine(); } }
}
`;
    write('unseen/soap.php', '<?php class SoapClient { function __construct(public $wsdl, public $options) {} }');
    const uses = write('unseen/uses.php', `${start}foreach (['React\\Http\\Io\\ClientRequestStream', 'Amp\\Http\\Client\\Request', 'Grpc\\AbstractCall'] as $name) echo (new $name())->line, "\\n";
echo get_class((new Shop())->open()), get_class(Shop::$one), (new Shop())->fail(), "\\n";`);
    const usesNone = write('unseen/none.php', `${start}echo (new \\Other\\Request())->line, (new \\Amp\\Http\\Client\\Response())->line, \\Amp\\Http\\Client\\Request::class; include 'own.php';`);
    // PHP lets nobody make a call in most of these places.
    write('unseen/own.php', `<?php namespace Own;
class SoapClient { public $of = 'own'; }
$client = new SoapClient(); echo $client->of;
${php?.version >= 80100 ? "const CLIENT = new \\SoapClient(null, ['location' => 'x', 'uri' => 'y']); function f($a = new \\SoapClient(null, ['location' => 'x', 'uri' => 'y'])) { static $b = new \\SoapClient(null, ['location' => 'x', 'uri' => 'y']); return $a; }" : ''}`);
    const cwd = path.join(dir, 'unseen');
    for (const [file, clients] of [[uses, ["ReactPHP's client", "Amp's client", 'grpc/grpc', 'SoapClient']], [usesNone, []]]) {
      const [plain, { calls, ...run }] = await Promise.all([alone([file], { cwd }), under([file], { cwd, look: async (nb) => assert.deepEqual(await nb.unseen(), clients) })]);
      assert.deepEqual([run, calls], [plain, []]);
      assert.equal(plain.ended, 'exit code 0', plain.stdout);
    }
  });

  it('has the errors of its own calls, and finds nothing of ours in its lists', async () => {
    const file = write('traces.php', `<?php
$url = getenv('ORIGIN') . '/json';
$fails = [
    'backtrack' => fn () => preg_match('/(*NO_JIT)(*NO_START_OPT)(*LIMIT_MATCH=1)a*b/', 'aaa'), 'depth' => fn () => preg_match('/(*NO_JIT)(*NO_START_OPT)(*LIMIT_DEPTH=1)a*b/', 'aaa'),
    'utf8' => fn () => preg_match('/a/u', "\\xff"), 'offset' => fn () => preg_match('/a/u', "\\xc3\\xbc", $m, 0, 1), 'internal' => fn () => @preg_match('/', ''),
    'stack' => fn () => preg_match('/^(?:(a)|b)+$/', str_repeat('ab', 1 << 16)),
];
foreach ($fails as $name => $fail) {
    $fail(); file_get_contents(__FILE__); echo $name, preg_last_error();
    $fail(); file_get_contents($url); echo preg_last_error();
    $fail(); $ch = curl_init($url); curl_setopt($ch, CURLOPT_RETURNTRANSFER, true); curl_exec($ch); echo preg_last_error();
    $fail(); is_file(__DIR__ . '/traces-none.php') || require 'traces-lib.php'; echo preg_last_error(), PHP_EOL;
}
$ch = curl_init('http://127.0.0.1:1/'); curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_exec($ch); $copy = curl_copy_handle($ch); echo curl_errno($ch), preg_replace('/after \\d+ ms/', '', curl_error($ch)), curl_errno($copy);
curl_exec($copy); echo curl_errno($copy), json_encode(curl_getinfo($copy, CURLINFO_HEADER_OUT));
echo json_encode(get_defined_functions()['user']), json_encode(array_slice(get_declared_classes(), -1)), json_encode(preg_grep('/netbridge/i', get_declared_classes()));
`);
    write('traces-lib.php', '<?php file_get_contents(__FILE__);');
    const [plain, { calls, ...run }] = await Promise.all([alone([file]), under([file])]);
    assert.match(plain.stdout, /^backtrack2222\ndepth3333\nutf84444\noffset5555\ninternal1111\n/);
    assert.deepEqual(run, plain);
    assert.equal(calls.length, 14);
  });

  it('may have another way to read its files', async () => {
    // As dg/bypass-finals does, and php-vcr, which only looks at files that are included.
    write('reads/wrapper.php', `<?php
final class Tape
{
    public $context; private $file; private $text; private $at = 0;
    static function on() { stream_wrapper_unregister('file'); stream_wrapper_register('file', self::class); }
    function stream_open($path, $mode, $options) {
        stream_wrapper_restore('file');
        $this->text = file_get_contents($path);
        // 128 is STREAM_OPEN_FOR_INCLUDE, which PHP has no name for.
        if ($options & 128) $this->text = str_replace(['final class', 'curl_exec('], ['class', 'taped('], $this->text);
        self::on();
        return true;
    }
    function stream_read($count) { $part = substr($this->text, $this->at, $count); $this->at += strlen($part); return $part; }
    function stream_eof() { return $this->at >= strlen($this->text); }
    function stream_stat() { return ['size' => strlen($this->text), 'mode' => 0100444]; }
    function stream_set_option() { return false; }
    function url_stat($path, $flags) { stream_wrapper_restore('file'); $stat = @stat($path); self::on(); return $stat; }
}
function taped($ch) { return 'from the tape'; }
if (isset($argv[1])) Tape::on();`);
    write('reads/lib.php', '<?php final class Shop { function get() { $ch = curl_init(getenv("ORIGIN") . "/json"); curl_setopt($ch, CURLOPT_RETURNTRANSFER, true); return curl_exec($ch); } }');
    const main = "require __DIR__ . '/lib.php'; echo json_encode((new ReflectionClass('Shop'))->isFinal()), (new Shop())->get(), PHP_EOL;";
    const file = write('reads/index.php', `<?php require __DIR__ . '/wrapper.php'; ${main} if (!isset($argv[1])) passthru(PHP_BINARY . ' ' . escapeshellarg(__FILE__) . ' tape');`);
    // So that the second process could have found it in our cache.
    await sleep(3100);
    const [plain, { calls, ...run }] = await Promise.all([alone([file]), under([file])]);
    assert.deepEqual(plain.stdout, 'true{"route":"json","ok":true}\nfalsefrom the tape\n');
    assert.deepEqual(run, plain);
    assert.equal(calls.length, 1);
    // The auto_prepend_file may do that too.
    const args = ['-d', 'display_errors=1', write('reads/only.php', `<?php ${main}`), 'tape'];
    write('reads/ini/a.ini', `auto_prepend_file="${path.join(dir, 'reads', 'wrapper.php')}"`);
    const env = { PHP_INI_SCAN_DIR: scan(path.join(dir, 'reads', 'ini')) };
    const [plain2, { calls: _, ...run2 }] = await Promise.all([alone(args, { env }), under(args, { env })]);
    assert.equal(plain2.stdout, 'falsefrom the tape\n');
    assert.deepEqual(run2, plain2);
  });

  it('prints no token, whatever it prints', async () => {
    const file = write('prints.php', `<?php
ini_set('default_socket_timeout', '1');
$o = getenv('ORIGIN');
set_error_handler(function ($code, $text) { echo $text, PHP_EOL; print_r(debug_backtrace()); return true; });
foreach (["$o/s500?mock", "$o/?refuse", "$o/ok?answer", "$o/?late", 'https://x.test/s500?mock', 'https://x.test/?refuse', 'https://x.test/ok?answer', 'https://x.test/?late'] as $url) {
    $stream = fopen($url, 'r', false, stream_context_create(['http' => ['header' => str_contains($url, 'ok') ? "X-A: 1\\r\\n" : ['X-A: 1']]]));
    echo "== $url ", $stream ? stream_get_meta_data($stream)['uri'] . ' ' . stream_get_contents($stream) : 'failed', PHP_EOL;
    if ($stream) print_r([stream_get_meta_data($stream), stream_context_get_options($stream), stream_context_get_params($stream)]);
    $ch = curl_init($url);
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_VERBOSE => true, CURLOPT_STDERR => $log = fopen('php://memory', 'w+'), CURLOPT_TIMEOUT => 1]);
    print_r([curl_exec($ch), curl_error($ch), curl_getinfo($ch)]);
    rewind($log); echo stream_get_contents($log);
}
print_r([$_SERVER, $_ENV, $GLOBALS]);
echo 'the token is ', getenv('NETBRIDGE_TOKEN'), PHP_EOL;
passthru(PHP_BINARY . ' -r ' . escapeshellarg("echo 'a child has ', getenv('NETBRIDGE_TOKEN'), PHP_EOL;"));
// This is how Symfony's Process puts the variables of a child together.
$env = $_ENV + array_intersect_key(getenv(), $_SERVER);
$one = proc_open([PHP_BINARY, '-r', 'echo "another has ", getenv("NETBRIDGE_TOKEN"), PHP_EOL;'], [1 => ['pipe', 'w']], $pipes, null, $env);
echo stream_get_contents($pipes[1]);
$two = proc_open(PHP_OS_FAMILY === 'Windows' ? 'set NETBRIDGE_TOKEN' : ['env'], [1 => ['pipe', 'w']], $pipes, null, array_filter($_SERVER, 'is_string'));
echo stream_get_contents($pipes[1]);`);
    const rules = rulesIn('prints.json', [
      { id: 'five', url: '*?mock', response: { status: 500, headers: {}, body: 'made up' } }, { id: 'refuse', url: '*?refuse', fail: 'ECONNREFUSED' },
      { id: 'an/swer', url: '*?answer', response: { status: 200, headers: {}, body: 'made up' } }, { id: 'late', url: '*?late', delayMs: 3000, response: { status: 200, headers: {}, body: 'made up' } },
    ]);
    const { stdout, calls } = await under(['-d', 'variables_order=EGPCS', file], { options: ['--mocks', rules] });
    const [, token] = /^the token is (\w{20,})$/m.exec(stdout);
    // The last one is the environment of a program that got what is in $_SERVER.
    assert.deepEqual(stdout.split('\n').filter((line) => line.includes(token)).map((line) => line.replace(token, '<token>')), ['the token is <token>', 'a child has <token>', 'another has <token>', 'NETBRIDGE_TOKEN=<token>']);
    for (const [encoded] of stdout.matchAll(/eyJ[\w-]+/g)) assert.ok(!Buffer.from(encoded, 'base64url').includes(token), encoded);
    // A call over http keeps its URL in all of that.
    const answers = stdout.split('\n').filter((line) => line.startsWith('== '));
    assert.deepEqual(answers.slice(0, 4), [`== ${origin.url}/s500?mock failed`, `== ${origin.url}/?refuse failed`, `== ${origin.url}/ok?answer ${origin.url}/ok?answer made up`, `== ${origin.url}/?late failed`]);
    for (const name of ['s500?mock', '?refuse', '?late']) assert.ok(stdout.includes(`fopen(${origin.url}/${name}): `) || php.version >= 80600, name);
    assert.deepEqual(calls.map((call) => call.mocked), ['five', 'five', 'refuse', 'refuse', 'an/swer', 'an/swer', 'late', 'late', 'five', 'five', 'refuse', 'refuse', 'an/swer', 'an/swer', 'late', 'late']);
  });

  it('gets a mocked redirect, and tells a proxy nothing of a mocked call', async () => {
    const seen = [];
    const proxy = net.createServer((socket) => socket.on('error', () => {}).on('data', (data) => seen.push(String(data)) && socket.end()));
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const file = write('ways-out.php', `<?php
$o = getenv('ORIGIN');
echo file_get_contents("$o/x?moved"), file_get_contents("$o/x?ok", false, stream_context_create(['http' => ['follow_location' => 1, 'proxy' => 'tcp://' . getenv('OTHER')]])), PHP_EOL;
foreach ([CURLOPT_PRE_PROXY => 'socks5://' . getenv('OTHER'), CURLOPT_PROXY => getenv('OTHER'), 10264 => 'nobody'] as $option => $value) {
    $ch = curl_init("$o/x?ok");
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    if (!@curl_setopt($ch, $option, $value)) { echo "made up again no\\n"; continue; }
    echo curl_exec($ch), ' ';
    // It has it again for the next one, which isn't mocked.
    curl_setopt($ch, CURLOPT_URL, "$o/json");
    echo curl_exec($ch) ? 'yes' : 'no', PHP_EOL;
}`);
      const rules = rulesIn('ways-out.json', [
        { id: 'moved', url: '*?moved', response: { status: 302, headers: { location: `${origin.url}/json` }, body: '' } },
        { id: 'ok', url: '*?ok', response: { status: 200, headers: {}, body: 'made up' } },
      ]);
      const { stdout } = await under([file], { env: { OTHER: `127.0.0.1:${proxy.address().port}` }, options: ['--mocks', rules] });
      const lines = stdout.trim().split('\n');
      assert.equal(lines[0], '{"route":"json","ok":true}made up');
      assert.deepEqual(lines.slice(1).map((line) => line.replace(' again', '')), ['made up no', 'made up no', 'made up no']);
      assert.equal(seen.length, 2);
      for (const data of seen) assert.doesNotMatch(data, /mock|key/);
    } finally {
      proxy.close();
    }
  });

  it('may let go of a stream without closing it', async () => {
    const file = write('dropped.php', `<?php
function drop($i) { $stream = fopen(getenv('ORIGIN') . "/big?kb=20&i=$i", 'r'); fgets($stream, 10); }
$kept = fopen(getenv('ORIGIN') . '/big?kb=20&i=kept', 'r');
for ($i = 0; $i < 60; $i++) drop($i);
$before = memory_get_usage();
for (; $i < 460; $i++) drop($i);
echo memory_get_usage() - $before < 100000 ? 'the same' : memory_get_usage() - $before, strlen(stream_get_contents($kept));
if (count((new ReflectionClass('_NetBridge\\Hooks'))->getStaticPropertyValue('streams')) > 3) echo 'still there';`);
    const { stdout, calls } = await under([file]);
    assert.equal(stdout, `the same${20 * 1024}`);
    assert.deepEqual([calls.length, calls.filter((call) => call.cancelled).length], [461, 460]);
  });

  it('may have any function turned off', async () => {
    const used = new Set();
    for (const name of fs.readdirSync(AGENT, { recursive: true }).map(String).filter((one) => one.endsWith('.php'))) {
      for (const [, one] of fs.readFileSync(path.join(AGENT, name), 'utf8').matchAll(/(?<!function |>|::|\$)\\?\b([a-z][a-z0-9_]+)\(/g)) used.add(one);
    }
    const file = write('off.php', '<?php echo "before"; $ch = curl_init(getenv("ORIGIN") . "/echo"); curl_setopt($ch, CURLOPT_POSTFIELDS, "a"); curl_exec($ch); try { echo file_get_contents(getenv("ORIGIN") . "/json"); fclose(fopen(getenv("ORIGIN") . "/json", "r")); } catch (Error $error) { echo get_class($error); } echo include "off-lib.php"; if (isset($argv[1])) throw new Exception("x");');
    write('off-lib.php', '<?php return curl_version() ? 1 : 0;');
    const list = spawnSync(php.command, ['-r', `echo implode(' ', array_filter(${JSON.stringify([...used]).replaceAll('"', "'")}, 'function_exists'));`], { encoding: 'utf8' }).stdout.split(' ');
    assert.ok(list.length > 120, list.join(' '));
    // The app needs these itself.
    const queue = list.filter((name) => !['getenv', 'curl_setopt'].includes(name)).concat('getenv,php_ini_loaded_file', 'array_map,dirname', 'function_exists,explode');
    const collector = await startSlowCollector({ after: 1 });
    const usual = await alone([file, 'end']);
    const harmed = [];
    try {
      const env = envForAgent(collector.port);
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const args = ['-d', `disable_functions=${next}`, file, 'end'];
          const run = await alone(args, { env });
          // The app does without most of them.
          if (isDeepStrictEqual(run, usual)) continue;
          const plain = await alone(args);
          if (!isDeepStrictEqual(run, plain)) harmed.push([next, run, plain]);
        }
      }));
      assert.deepEqual(harmed, []);
    } finally {
      collector.close();
    }
  });

  it('can talk to netbridge itself, which is not a call to show or to mock', async () => {
    const file = write('own_calls.php', `<?php
foreach (['localhost', '127.0.0.1'] as $host) {
    $url = "http://$host:" . getenv('NETBRIDGE_PORT') . '/api/requests';
    $ch = curl_init($url);
    curl_exec($ch);
    echo file_get_contents($url);
}`);
    const { calls, ...run } = await under([file], { options: ['--mocks', rulesIn('all.json', [{ id: 'all', url: '*', fail: 'ECONNREFUSED' }])] });
    assert.deepEqual([run, calls], [{ stdout: '[][][][]', stderr: '', ended: 'exit code 0' }, []]);
  });

  it('has only the beginning of a long body in the list', async () => {
    const file = write('long.php', `<?php ini_set('memory_limit', '24M'); $ch = curl_init(getenv('ORIGIN') . '/big?kb=2000'); curl_setopt($ch, CURLOPT_RETURNTRANSFER, true); echo strlen(curl_exec($ch));`);
    const { stdout, calls } = await under([file], { env: { NETBRIDGE_BODY_LIMIT: '1000' } });
    assert.equal(stdout, String(2000 * 1024));
    assert.deepEqual([calls[0].resBody.length, calls[0].resBodySize ?? calls[0].resSize], [1000, 2000 * 1024]);
  });

  describe('under a netbridge that is slow', { concurrency: 3 }, () => {
    const code = `<?php
function call(string $name): string {
    $ch = curl_init(getenv('ORIGIN') . "/echo?$name");
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_POSTFIELDS => str_repeat('x', (int) $GLOBALS['argv'][1])]);
    return curl_exec($ch) === false ? curl_error($ch) : (string) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
}
echo call('mocked'), "\\n";
fgets(STDIN);
$start = hrtime(true);
echo call('two'), ' ', call('three'), ' ', hrtime(true) - $start > 3.5e9 ? 'late' : 'at once', "\\n";
fgets(STDIN);
`;
    const started = [];
    after(() => {
      for (const { child, collector } of started) {
        child.kill();
        collector.close();
      }
    });

    /** Start an app that makes a call, two more after `goOn()`, and then stays until `end()`. */
    async function start(options, { size = 1, env } = {}) {
      const file = write('slow.php', code);
      const collector = await startSlowCollector({ rules: [{ id: 'r', enabled: true, method: '', url: '*mocked', fail: 'by a rule' }], ...options });
      const child = spawn(php.command, [file, String(size)], { cwd: dir, env: { ...process.env, ...envOf(envForAgent(collector.port)), ...env }, stdio: 'pipe' });
      const printed = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (printed[name] += text));
      const ended = new Promise((resolve) => child.on('close', resolve));
      started.push({ child, collector });
      let count = 0;
      return {
        collector,
        async line() {
          const at = count++;
          return waitFor(() => printed.stdout.split('\n').slice(0, -1)[at], { timeoutMs: 30_000, label: `line ${at} of ${JSON.stringify(printed)}` });
        },
        goOn: () => child.stdin.write('\n'),
        async end() {
          child.stdin.end('\n');
          assert.deepEqual([await ended, printed.stderr], [0, '']);
          assert.deepEqual(collector.told.filter((message) => message.isEarly), [], 'it is told nothing before it has said what it is');
        },
        calls() {
          const { told: all } = collector;
          const last = (id) => all.filter((message) => message.id === id).pop().phase;
          return all.filter((message) => message.phase === 'start').map(({ id, url }) => `${new URL(url).search.slice(1)} ${last(id)}`);
        },
      };
    }

    it('has its mock rules from the first call on', async () => {
      const app = await start({ after: 400 });
      assert.match(await app.line(), /by a rule/);
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), ['mocked error', 'two end', 'three end']);
    });

    it('waits for them once, and tells of its calls as soon as it can', async () => {
      const app = await start();
      assert.equal(await app.line(), '200');
      app.collector.answer();
      await sleep(100);
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), ['mocked end', 'two end', 'three end']);
    });

    it('ends by itself if there is never an answer, and the next one does not wait', async () => {
      const app = await start();
      await app.line();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), []);
      const begun = Date.now();
      await alone(['-d', 'display_errors=1', write('next.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json");')], { env: envForAgent(app.collector.port) });
      assert.ok(Date.now() - begun < 1900, `it took ${Date.now() - begun} ms`);
    });

    it('is not held up when nobody takes in what it tells', async () => {
      const app = await start({ after: 1 }, { size: 1_500_000, env: { NETBRIDGE_BODY_LIMIT: '2000000' } });
      assert.match(await app.line(), /by a rule/);
      app.collector.pause();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      app.collector.resume();
      await app.end();
      assert.deepEqual(app.calls(), ['mocked error', 'two end', 'three end']);
    });

    it('goes on when nobody is there', async () => {
      const file = write('nobody.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json");');
      assert.deepEqual(await alone([file], { env: envForAgent(9) }), { stdout: '{"route":"json","ok":true}', stderr: '', ended: 'exit code 0' });
    });

    it('goes on when somebody else is there, or nobody any longer', async () => {
      const file = write('stranger.php', '<?php for ($i = 0; $i < 3; $i++) echo $a = file_get_contents(getenv("ORIGIN") . "/json?$i");');
      const flood = (head, line) => (socket) => {
        const block = line.repeat(5000);
        const more = () => {
          while (!socket.destroyed && socket.write(block));
        };
        socket.write(head);
        socket.on('drain', more);
        more();
      };
      const strangers = {
        'with another protocol': (socket) => socket.write('SSH-2.0-OpenSSH_9\r\n'),
        'with a page': (socket) => socket.end('HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n<html>\n[no list\n</html>'),
        'that has no end': flood('HTTP/1.1 200 OK\r\n\r\n', 'some text\n'),
        'that has no end and no lines': flood('', 'some text'),
        'that hangs up': (socket) => socket.destroy(),
      };
      for (const [name, answer] of Object.entries(strangers)) {
        let told = '';
        const sockets = new Set();
        const server = net.createServer((socket) => {
          sockets.add(socket);
          socket.on('error', () => {}).on('data', (data) => (told += data)).once('data', () => answer(socket));
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const begun = Date.now();
        try {
          const run = await alone([file], { env: envForAgent(server.address().port) });
          assert.deepEqual(run, { stdout: '{"route":"json","ok":true}'.repeat(3), stderr: '', ended: 'exit code 0' }, name);
          assert.ok(Date.now() - begun < 5000, `${name}: it took ${Date.now() - begun} ms`);
          assert.doesNotMatch(told, /"phase"/, name);
        } finally {
          for (const socket of sockets) socket.destroy();
          server.close();
        }
      }
      const app = await start({ after: 1 });
      await app.line();
      app.collector.close();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
    });

    it('is not harmed by an error in netbridge, wherever that is', async () => {
      // These only hand something on, and all the others are called through them. PHP or the app calls
      // them, so nothing could catch what the first line of one throws: that is where the fault goes.
      const simple = /^(mark|done|path|path_once|quiet|args|same|isUrl|before__|__construct|__destruct|stream_\w+|url_stat|setting|load|trouble|curl_\w+|file\w*|f\w+|readfile|copy|get_\w+|proc_\w+|soap|atEnd|ask|take|uncover|stat|_netbridge_\w+)$/;
      const agent = path.join(asGiven, 'faulty');
      const names = [];
      for (const name of fs.readdirSync(AGENT, { recursive: true }).map(String)) {
        const from = path.join(AGENT, name);
        if (!fs.statSync(from).isFile()) continue;
        const changed = fs.readFileSync(from, 'utf8').replace(/^( *(?:(?:public|private|static) )*function (\w+)\([^{;]*\{)$|^( *(?:(?:public|private|static) )*function (\w+)\(.*\n *\{)$/gm, (all, _a, one, _b, two) => {
          const which = `${path.basename(name, '.php')}-${one ?? two}`;
          if (!name.startsWith('netbridge') || simple.test(one ?? two)) return all;
          names.push(which);
          return `${all} if (\\getenv('FAULT') === '${which}') throw new \\Error('Fault');`;
        });
        fs.mkdirSync(path.dirname(path.join(agent, name)), { recursive: true });
        fs.writeFileSync(path.join(agent, name), changed);
      }
      assert.ok(names.length > 50, names.join(' '));
      const collector = await startSlowCollector({ after: 1 });
      try {
        const args = [fixture('cases.php'), 'plain', 'to_the_output', 'post', 'form', 'upload', 'redirect', 'functions_of_a_class', 'not_found', 'copied_and_reset', 'closed', 'multi', 'contents_redirect', 'opened', 'contents_refused'];
        const plain = await alone(args);
        const queue = names.slice();
        const harmed = [];
        // Windows takes two seconds to say that a connection was refused.
        await Promise.all(Array.from({ length: windows ? 8 : 3 }, async () => {
          for (let next = queue.shift(); next; next = queue.shift()) {
            const run = await alone(args, { env: { ...envForAgent(collector.port, agent), FAULT: next } });
            const lines = run.stdout.split('\n');
            if (!isDeepStrictEqual(run, plain)) harmed.push([next, run.ended, run.stderr, lines.find((line) => !plain.stdout.includes(line)) ?? `${lines.length} lines`]);
          }
        }));
        assert.deepEqual(harmed, []);
      } finally {
        collector.close();
      }
    });

    it('is in it by another path of its folder too', async () => {
      const file = write('linked/index.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json"), json_encode(get_included_files()), PHP_EOL;');
      const link = path.join(dir, 'linked', 'agent');
      fs.symlinkSync(AGENT, link, 'junction');
      const collector = await startSlowCollector({ after: 1 });
      try {
        assert.deepEqual(await alone([file], { env: envForAgent(collector.port, link) }), await alone([file]));
        assert.equal(collector.told.filter((message) => message.phase === 'start').length, 1);
      } finally {
        collector.close();
      }
    });

    it('is not harmed by a netbridge that is broken', async () => {
      const file = write('broken.php', '<?php echo file_get_contents(getenv("ORIGIN") . "/json");');
      // One that was removed while the app is running, or lost some of its variables on the way.
      const env = envForAgent(9);
      for (const gone of ['NETBRIDGE_PHP_PREPEND', 'NETBRIDGE_PHP_APPEND', 'NETBRIDGE_PORT', 'PHP_INI_SCAN_DIR', 'NETBRIDGE_PHP_CACHE']) {
        const { [gone]: _, ...others } = env;
        assert.deepEqual(await alone([file], { env: others }), { stdout: '{"route":"json","ok":true}', stderr: '', ended: 'exit code 0' }, gone);
      }
    });
  });
});

describe('the variables for PHP', () => {
  const ini = path.join(AGENT, 'ini');
  const d = path.delimiter;

  it('keep the folders that are there', () => {
    assert.equal(phpFolders(ini), `${d}${ini}`);
    assert.equal(phpFolders(ini, `/a${d}/b`), `/a${d}/b${d}${ini}`);
    assert.equal(phpFolders(ini, `${d}${ini}`), `${d}${ini}`);
    assert.ok(hasPhpAgent(`${d}${ini}`) && !hasPhpAgent(`${d}/a`));
  });

  it('name the router script of a server', () => {
    const cwd = fixture('web');
    const dist = path.join(ROOT, 'dist');
    const ours = path.join(AGENT, 'router.php');
    const [router, index] = [path.join(cwd, 'router.php'), path.join(cwd, 'index.php')];
    const of = (...command) => phpCommand(command, dist, cwd);
    assert.deepEqual(of('php', '-S', 'localhost:1', 'router.php'), { command: ['php', '-S', 'localhost:1', ours], env: { NETBRIDGE_PHP_ROUTER: router } });
    assert.deepEqual(of('/usr/bin/php8.1', '-S', 'localhost:1', '-t', '.', 'index.php').env, { NETBRIDGE_PHP_ROUTER: index });
    for (const command of [['php', 'index.php'], ['php', '-S', 'localhost:1'], ['php', '-S', 'localhost:1', '-t', '.'], ['php', '-S', 'localhost:1', 'none.php'], ['node', '-S', 'index.php'], []]) {
      assert.deepEqual(phpCommand(command, dist, cwd), { command, env: {} });
    }
  });
});

it('the files that every PHP loads can be read by old ones too', () => {
  for (const name of ['prepend.php', 'append.php', 'theirs.php']) {
    const text = fs.readFileSync(path.join(ROOT, 'agents', 'php', name), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    assert.doesNotMatch(text, /\?->|\?\?|\bfn\b|\bmatch\b|= \[|: (?:string|bool|void|array)\b|\bstatic fn\b/, name);
  }
});
