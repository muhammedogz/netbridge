/**
 * Apps on Dart. They must not notice netbridge, and their calls have to be in
 * the list, each under the request it was made for. Without a Dart on this
 * machine the tests are left out, and without packages those that need them.
 * The one that NETBRIDGE_TEST_DART names has to have all, see ci.yml.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { CLI, FIXTURES, ROOT, end, runCli, settled, sleep, startOrigin, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { DartApps, dartOptions, newFolder } = require('../dist/dart.js');
const { DartStack } = require('../dist/dartstack.js');
const { flutterCommand } = require('../dist/flutter.js');

const windows = process.platform === 'win32';
const given = process.env.NETBRIDGE_TEST_DART;
const frog = process.env.NETBRIDGE_TEST_DART_FROG;
const flutter = process.env.NETBRIDGE_TEST_FLUTTER;
/** An emulator or a phone, by its id. Otherwise the app runs on this machine, in the one that `flutter test` uses. */
const phone = process.env.NETBRIDGE_TEST_FLUTTER_DEVICE;

function findDart() {
  // On Windows the one of Flutter is a .bat, which spawn() can't start.
  const command = given ?? 'dart';
  const version = /version: (\d+)\.(\d+)/.exec(spawnSync(command, ['--version'], { encoding: 'utf8' }).stdout ?? '');
  return version && Number(version[1]) * 100 + Number(version[2]) >= 219 ? command : undefined;
}

const dart = findDart();
const SOURCES = path.join(FIXTURES, 'dart');
const lineOf = (file, text) => fs.readFileSync(path.join(SOURCES, file), 'utf8').split('\n').findIndex((line) => line.includes(text)) + 1;
const same = (text) => text.replaceAll('\r\n', '\n').replace(/port = \d+/g, 'port = 1');

async function freePort() {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

describe('the command of an app on Dart', () => {
  const optionsOf = (...words) => dartOptions(words, 'F', 'x');
  const info = `--write-service-info=${path.join('F', 'vm-x.json')}`;
  const all = ['-DSILENT_VM_SERVICE=true', '--enable-vm-service=0', '--no-dds', '--pause-isolates-on-start', info];

  it('has our options if it runs one', () => {
    assert.deepEqual(optionsOf('run'), all);
    assert.deepEqual(optionsOf('run', 'bin/a.dart', '--observe'), all, 'that option is for the app');
    assert.deepEqual(optionsOf('--enable-asserts', 'a.dart', 'x'), all);
    assert.deepEqual(optionsOf('run', '--enable-vm-service=8181', 'a.dart'), ['--pause-isolates-on-start', info]);
    assert.deepEqual(optionsOf('run', '--observe', '--pause-isolates-on-start', 'a.dart'), [info.replace('.json', '-keep.json')]);
  });

  it('stays as it is if not', () => {
    for (const words of [[], ['--version'], ['pub', 'get'], ['compile', 'exe', 'a.dart'], ['test'], ['run', '--write-service-info=x', 'a.dart']]) assert.deepEqual(optionsOf(...words), [], words.join(' '));
  });
});

describe('the command of an app on Flutter', () => {
  let dir;
  let folder;
  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-flutter-')));
    folder = path.join(dir, 'ours');
    for (const name of ['lib', 'ours', 'other']) fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: shop\n');
    for (const name of ['lib/main.dart', 'lib/main_dev.dart', 'other/main.dart']) fs.writeFileSync(path.join(dir, name), '');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = (...words) => flutterCommand(words, folder, path.join(ROOT, 'dist', 'agents', 'dart'), dir);
  const ours = () => [`--target=${path.join(folder, 'main.dart')}`, `--vmservice-out-file=${path.join(folder, 'vm-flutter.txt')}`];
  const main = () => fs.readFileSync(path.join(folder, 'main.dart'), 'utf8');

  it('starts our file, which starts that of the app', () => {
    assert.deepEqual(command('flutter', 'run', '-d', 'emulator-5554'), ['flutter', 'run', ...ours(), '-d', 'emulator-5554']);
    assert.match(main(), /import 'package:shop\/main\.dart' as app;/);
    assert.deepEqual(command('fvm', 'flutter', 'run', '-t', 'lib/main_dev.dart', '--flavor', 'dev'), ['fvm', 'flutter', 'run', ...ours(), '--flavor', 'dev']);
    assert.match(main(), /import 'package:shop\/main_dev\.dart' as app;/);
    command('flutter', 'run', '--target=other/main.dart');
    assert.match(main(), /import 'file:\/\/\/.*\/other\/main\.dart' as app;/);
  });

  it('stays as it is where we have no way in', () => {
    for (const words of ['flutter pub get', 'flutter test', 'flutter run --release', 'flutter run --profile', 'flutter run -d chrome', 'flutter run -dchrome', 'flutter run -t nowhere.dart', 'flutter run --vmservice-out-file=x', 'make flutter run'].map((text) => text.split(' '))) {
      assert.equal(command(...words).join(' '), words.join(' '));
    }
  });
});

it('reads the stack traces of Dart', () => {
  // On Windows a url without the letter of a drive names no file.
  const root = windows ? 'file:///C:' : 'file://';
  const trace = [
    `#0      _Client._open (${root}/x/dist/agents/dart/netbridge.dart:1:2)`,
    '#1      IOClient.send (package:http/src/io_client.dart:117:38)',
    '<asynchronous suspension>',
    `#2      Shop.load.<anonymous closure> (${root}/app/lib/shop.dart:12:5)`,
    '#3      _rootRun (dart:async/zone.dart:1399:13)',
    `#4      main (${root}/app/bin/main.dart:3)`,
  ].join('\n');
  const lines = new DartStack(os.tmpdir()).lines(trace);
  assert.deepEqual(lines.map(({ line, name }) => [line, name]), [[12, 'Shop.load'], [3, 'main']]);
});

/**
 * What an app that waits before main() is for netbridge. The first connection
 * is dropped, and on the next one the news that the app waits comes in the same
 * piece as the answers to what was asked before.
 */
async function startService(asked) {
  const frame = (message) => {
    const text = Buffer.from(JSON.stringify(message));
    const head = Buffer.from([0x81, 126, 0, 0]);
    head.writeUInt16BE(text.length, 2);
    return Buffer.concat([head, text]);
  };
  let tries = 0;
  const server = http.createServer().on('upgrade', (_, socket) => {
    socket.on('error', () => {});
    if (++tries === 1) return socket.destroy();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');
    let data = Buffer.alloc(0);
    socket.on('data', (more) => {
      data = Buffer.concat([data, more]);
      const answers = [];
      while (data.length > 5) {
        const long = (data[1] & 0x7f) === 126;
        const from = (long ? 4 : 2) + 4;
        const to = from + (long ? data.readUInt16BE(2) : data[1] & 0x7f);
        if (data.length < to) break;
        const { id, method, params } = JSON.parse(data.subarray(from, to).map((byte, i) => byte ^ data[from - 4 + (i & 3)]).toString());
        data = data.subarray(to);
        asked.push([method, params]);
        answers.push(frame({ id, result: method === 'getVM' ? { pid: 1, isolates: [] } : {} }));
        if (method === 'getVM') answers.push(frame({ method: 'streamNotify', params: { event: { kind: 'PauseStart', isolate: { id: 'main' } } } }));
      }
      if (answers.length) socket.write(Buffer.concat(answers));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

it('has an app go on that waits before main(), however its news come', async () => {
  const asked = [];
  const server = await startService(asked);
  const folder = newFolder();
  const apps = new DartApps({ folder, agent: folder, port: 1, token: '', mocks: { list: () => [], onChange: () => {} } });
  try {
    fs.writeFileSync(path.join(folder, 'vm-x.json'), JSON.stringify({ uri: `http://127.0.0.1:${server.address().port}/code=/` }));
    await waitFor(() => asked.some(([method, params]) => method === 'resume' && params.isolateId === 'main'), { label: 'the app to go on' });
  } finally {
    await apps.close();
    server.closeAllConnections?.();
    server.close();
  }
});

describe('an app on Dart', { skip: !dart && !given && 'not installed', concurrency: 2 }, () => {
  let origin;
  let dir;
  let hasPackages = false;
  before(async () => {
    assert.ok(dart, `${given} is no Dart that netbridge works with`);
    origin = await startOrigin();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-dart-')));
    fs.cpSync(SOURCES, dir, { recursive: true });
    const get = (...options) => spawnSync(dart, ['pub', 'get', ...options], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    hasPackages = get('--offline').status === 0;
    if (!hasPackages && given) {
      const { status, stderr } = get();
      assert.equal(status, 0, stderr);
      hasPackages = true;
    }
  });
  after(async () => {
    await origin?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const envOf = (env) => ({ ORIGIN: origin.url, DART_SUPPRESS_ANALYTICS: 'true', ...env });

  /** Run a command to its end, without netbridge. */
  async function alone(command, { env, cwd = dir } = {}) {
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. */
  async function under(command, { env, cwd = dir, options = [], cli } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd, ...(cli && { cli }) });
    try {
      const over = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => over.test(nb.printed.stderr), { timeoutMs: 90_000, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
      const stderr = nb.printed.stderr.replace(over, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
      const full = await Promise.all(calls.map(async ({ id }) => (await fetch(`${nb.base}/api/requests/${encodeURIComponent(id)}`)).json()));
      return { stdout: same(nb.printed.stdout), stderr: same(stderr), ended: over.exec(nb.printed.stderr)[1], calls: full };
    } finally {
      await nb.stop();
    }
  }

  const seen = ({ stdout, stderr, ended }) => ({ stdout, stderr, ended });
  const brief = ({ method, url, status, error, reqBody, resBody }) =>
    `${method} ${url.replace(/^http:\/\/[^/]+/, '')}${reqBody ? ` ${reqBody}` : ''} > ${error ? /refused|closed|aborted/i.exec(error)[0].toLowerCase() : `${status} ${resBody ?? ''}`}`;

  it('gets what it gets without netbridge, with each call in the list', async () => {
    const command = [dart, 'run', 'cases.dart'];
    const [without, run] = await Promise.all([alone(command), under(command)]);
    assert.deepEqual(seen(run), seen(without));
    assert.equal(run.ended, 'exit code 0', run.stderr);
    const JSON_ = 'GET /json > 200 {"route":"json","ok":true}';
    const GZIP = 'GET /gzip > 200 {"route":"gzip","compressed":true}';
    const calls = run.calls.sort((a, b) => a.ts - b.ts);
    const big = calls.find(({ url }) => url.includes('/big'));
    assert.equal(big.resBody.length, 256 * 1024);
    assert.equal(big.resBodyTruncated, true);
    assert.deepEqual(
      calls.filter((call) => call !== big).map(brief).sort(),
      [
        ...Array(9).fill(JSON_),
        JSON_.replace('json', 'json?a=1&b=%20'),
        'POST /echo ü1-2\n!okab > 200 {"echoed":"ü1-2\\n!okab"}',
        GZIP,
        GZIP,
        'GET /moved > 200 {"route":"json","ok":true}',
        'GET /moved > 302 it is somewhere else',
        'GET /private > 200 {"route":"private"}',
        'GET / > refused',
        'GET /boom > closed',
        'GET /slow > 200 x',
        'GET /json > aborted',
        'GET / > 101 ',
      ].sort()
    );
    assert.equal(calls.find(({ url }) => url.endsWith('/slow')).cancelled, true);
    const post = calls.find(({ method }) => method === 'POST');
    assert.deepEqual([post.reqHeaders['content-type'], post.reqHeaders['transfer-encoding']].flat(), ['text/plain; charset=utf-8', 'chunked']);
    // The innermost line is the one that asks the client.
    const [inner] = calls.find(({ url }) => url.includes('a=1')).stack;
    assert.deepEqual([inner.file, inner.line], ['cases.dart', lineOf('cases.dart', "'by_host'")]);
  });

  it('gets the same answers through the clients that are on top of dart:io', async (t) => {
    if (!hasPackages) return t.skip('no packages');
    const command = [dart, 'run', 'clients.dart'];
    const [without, run] = await Promise.all([alone(command), under(command)]);
    assert.deepEqual(seen(run), seen(without));
    assert.equal(run.ended, 'exit code 0', run.stderr);
    const lines = ['http.post', 'client.send', 'http.get', "dio.post<Object?>('/echo'", "'/gzip'", "'/nowhere'"].map((text) => `clients.dart:${lineOf('clients.dart', text)}`);
    assert.deepEqual(run.calls.sort((a, b) => a.ts - b.ts).map(({ stack }) => stack[0] && `${stack[0].file}:${stack[0].line}`), lines);
  });

  it('ends as it does without netbridge, and its last call is there', async () => {
    for (const how of ['exit', 'error', 'none', ...(windows ? [] : ['kill'])]) {
      const command = [dart, 'ends.dart', how];
      const [without, run] = await Promise.all([alone(command), under(command)]);
      // netbridge tells of a signal by its name as well.
      assert.deepEqual(seen(run), seen(without), how);
      assert.deepEqual(run.calls.map(brief), ['GET /json > 200 {"route":"json","ok":true}'], how);
    }
  });

  it('goes on when netbridge is killed', { skip: windows && 'the app ends with it there' }, async () => {
    const child = spawn(process.execPath, [CLI, '--port', '0', '--', dart, 'ends.dart', 'wait'], { cwd: dir, env: { ...process.env, ...envOf(), TMPDIR: dir }, stdio: ['ignore', 'pipe', 'ignore'] });
    let printed = '';
    child.stdout.setEncoding('utf8').on('data', (text) => (printed += text));
    await waitFor(() => printed.includes('waiting'), { timeoutMs: 40_000, label: 'the app' });
    child.kill('SIGKILL');
    await waitFor(() => printed.includes('done'), { timeoutMs: 30_000, label: 'the end of the app' });
  });

  it('runs without what fails in the agent', async () => {
    // A copy of netbridge for each, in which one part of the agent is broken.
    const source = fs.readFileSync(path.join(ROOT, 'agents', 'dart', 'netbridge.dart'), 'utf8');
    const parts = source.split('quiet(() ').length - 1;
    assert.ok(parts > 20);
    const dist = path.join(dir, 'broken', 'dist');
    fs.cpSync(path.join(ROOT, 'dist'), dist, { recursive: true, filter: (file) => !/agents.(java|dotnet|ruby|python)/.test(file) });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'broken', 'node_modules'), 'junction');
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'broken', 'package.json'));
    fs.cpSync(path.join(ROOT, 'ui'), path.join(dir, 'broken', 'ui'), { recursive: true });
    const file = path.join(dist, 'agents', 'dart', 'netbridge.dart');
    const command = [dart, 'run', 'cases.dart', 'get', 'post', 'gzip', 'refused', 'given_up', 'by_hand', 'aborted', 'paused', 'as_future'];
    const without = await alone(command);
    // All of them at once, by a number that the app is given: this compiles only once.
    let at = 0;
    const broken = source
      .replace(/quiet\(\(\) (?:=> )?/g, (start) => `quiet(${++at}, () ${start.endsWith('=> ') ? '=> ' : ''}`)
      .replace('T? quiet<T>(T? Function() act) {\n  try {', "final int _bad = int.parse(Platform.environment['BAD']!);\nT? quiet<T>(int part, T? Function() act) {\n  try {\n    if (part == _bad) throw StateError('broken');")
      .replace(/quiet\((_\w+)\)/g, 'quiet(0, $1)');
    fs.writeFileSync(file, broken);
    const main = path.join(dist, 'agents', 'dart', 'main.dart');
    fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('quiet(() ', 'quiet(1000, () '));
    const cli = path.join(dist, 'cli.js');
    const next = [1000, ...Array.from({ length: parts }, (_, i) => i + 1)];
    const work = async () => {
      for (let part = next.shift(); part; part = next.shift()) {
        const run = await under(command, { cli, env: { BAD: String(part) } });
        assert.deepEqual(seen(run), seen(without), `part ${part}`);
      }
    };
    await Promise.all([work(), work()]);
    // And one that doesn't compile.
    fs.writeFileSync(file, 'nonsense');
    assert.deepEqual(seen(await under(command, { cli, env: { BAD: '0' } })), seen(without));
  });

  it('starts, and is captured, if something else than netbridge starts it', { skip: windows && 'only the command itself there' }, async () => {
    const own = path.dirname(spawnSync('sh', ['-c', `command -v "${dart}"`], { encoding: 'utf8' }).stdout.trim());
    const env = { PATH: `${own}${path.delimiter}${process.env.PATH}` };
    const command = ['sh', '-c', 'dart ends.dart exit; echo $?; dart --version >/dev/null 2>&1; echo $?'];
    const run = await under(command, { env });
    assert.equal(run.stdout, '4\n0\n');
    assert.equal(run.calls.length, 1);
    // What is left behind by a netbridge that is gone.
    const folder = fs.mkdtempSync(path.join(dir, 'gone-'));
    const front = path.join(ROOT, 'dist', 'bin', 'dart');
    const later = await alone(['sh', '-c', 'dart ends.dart exit; echo $?'], { env: { PATH: `${front}${path.delimiter}${env.PATH}`, NETBRIDGE_DART: folder, NETBRIDGE_PORT: String(await freePort()) } });
    assert.equal(later.stdout, '4\n');
  });

  it('can have a VM service of its own', async () => {
    const run = await under([dart, 'run', '--enable-vm-service=0', 'cases.dart', 'get']);
    assert.match(run.stdout, /VM service is listening on/);
    assert.match(run.stdout, /get: 200 OK/);
    assert.equal(run.calls.length, 1);
  });

  it('gets what the mock rules say', async () => {
    const rules = [
      { url: '/json', method: 'GET', response: { status: 201, headers: { 'content-type': 'application/json', 'x-mock': 'yes' }, body: '{"mocked":true}' } },
      { url: '*/gzip', fail: 'down for tests' },
      { url: '/echo', delayMs: 700 },
      { url: '/moved', response: { status: 302, headers: { location: `${origin.url}/json` } } },
    ];
    const file = path.join(dir, 'mocks.json');
    fs.writeFileSync(file, JSON.stringify(rules));
    fs.writeFileSync(
      path.join(dir, 'mocked.dart'),
      `import 'dart:convert';
import 'dart:io';
Future<void> main() async {
  final client = HttpClient();
  for (final path in ['/json', '/gzip', '/echo', '/moved', '/terse']) {
    final watch = Stopwatch()..start();
    try {
      final request = await client.postUrl(Uri.parse('\${Platform.environment["ORIGIN"]}$path'));
      request.headers.set('origin', 'http://shop.test');
      request.write('x');
      final response = await request.close();
      print('$path \${request.uri.path} \${response.statusCode} \${await utf8.decodeStream(response)} \${watch.elapsedMilliseconds >= 700}');
    } on SocketException catch (error) {
      print('$path \${error.message} \${error.osError?.message}');
    }
  }
  final response = await (await client.getUrl(Uri.parse('\${Platform.environment['ORIGIN']}/json'))).close();
  print('\${response.statusCode} \${response.headers.value('x-mock')} \${await utf8.decodeStream(response)}');
  client.close();
}
`
    );
    const run = await under([dart, 'run', 'mocked.dart'], { options: ['--mocks', file] });
    assert.deepEqual(run.stdout.split('\n'), [
      '/json /json 200 {"route":"json","ok":true} false',
      '/gzip down for tests Connection refused',
      '/echo /echo 200 {"echoed":"x"} true',
      '/moved /moved 302  false',
      '/terse /terse 200 {"route":"terse"} false',
      '201 yes {"mocked":true}',
      '',
    ]);
    assert.deepEqual(run.calls.sort((a, b) => a.ts - b.ts).map(({ mockAction }) => mockAction), [undefined, 'fail', 'delay', 'response', undefined, 'response']);
    assert.ok(run.calls.every(({ url }) => url.startsWith(origin.url)));
  });

  it('has each call under its request, and ends by Ctrl+C', async () => {
    const port = await freePort();
    const nb = await runCli({ command: [dart, 'run', 'server.dart'], env: envOf({ PORT: String(port) }), cwd: dir });
    try {
      const get = (route) => fetch(`http://127.0.0.1:${port}${route}`).then((res) => res.text());
      await waitFor(() => nb.printed.stdout.includes('listening'), { timeoutMs: 40_000, label: 'the server' });
      await Promise.all(['/a', '/b', '/quiet'].map(get));
      const list = await nb.waitForRequests((all) => all.length >= 6 && all.every(settled));
      assert.equal(list.length, 6, 'the one that made no call is not in there');
      for (const call of list.filter(({ source }) => source !== 'inbound')) {
        const parent = list.find(({ id }) => id === call.parentId);
        assert.equal(new URL(parent.url).pathname, new URL(call.url).searchParams.get('for'));
      }
      // A rule that is made while the app runs.
      const rule = { url: '/echo', response: { status: 200, body: 'mocked' } };
      const res = await fetch(`${nb.base}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rule) });
      assert.ok(res.ok, await res.text());
      assert.match(await waitFor(async () => /.*mocked$/.exec(await get('/c'))?.[0]), /mocked$/);
      if (windows) return;
      nb.child.kill('SIGINT');
      assert.deepEqual(await nb.exited, { code: 0, signal: null });
      assert.match(nb.printed.stdout, /bye/);
    } finally {
      await nb.stop();
    }
  });

  /**
   * What an app on a framework has to do under the command that people use for
   * it. `edit` changes its source, for one that reloads.
   */
  // One with keys to press wants a terminal.
  const inTerminal = (...words) => ['script', '-qec', words.join(' '), '/dev/null'];

  async function checkFramework({ command, cwd, file, edit, env, stop = 'SIGINT' }) {
    const start = async (run) => {
      const port = await freePort();
      const words = command(String(port));
      return { ...(await run(words, envOf({ PORT: String(port), ...env }))), url: `http://127.0.0.1:${port}/orders` };
    };
    const answer = async (url) => {
      const res = await waitFor(() => fetch(url), { timeoutMs: 60_000, label: url });
      return { status: res.status, ours: res.headers.get('x-ours'), body: await res.text() };
    };
    const without = await start((words, vars) => ({ child: spawn(words[0], words.slice(1), { cwd, env: { ...process.env, ...vars }, stdio: 'ignore' }) }));
    const expected = await answer(without.url);
    end(without.child);
    const nb = await start(async (words, vars) => ({ nb: await runCli({ command: words, env: vars, cwd }) }));
    try {
      assert.deepEqual(await answer(nb.url), expected);
      const check = async (list) => {
        const lines = fs.readFileSync(path.join(cwd, file), 'utf8').split('\n');
        const own = list.filter(({ url }) => url.startsWith(origin.url));
        const requests = list.filter(({ source }) => source === 'inbound');
        assert.deepEqual([own.length, requests.length], [2, 1]);
        for (const [i, text] of ['http.get', '/slow-ish'].entries()) {
          const call = own.find(({ url }) => url.endsWith(['/json', '/slow-ish'][i]));
          assert.equal(call.parentId, requests[0].id);
          assert.equal(call.stack[0].file, path.relative(cwd, path.join(cwd, file)).split(path.sep).join('/'));
          assert.equal(call.stack[0].line, lines.findIndex((line) => line.includes(text)) + 1);
        }
      };
      await check(await nb.nb.waitForRequests((all) => all.length >= 3 && all.every((one) => settled(one) || !one.url.startsWith(origin.url))));
      const rule = { url: '/json', response: { status: 200, body: 'mocked' } };
      await fetch(`${nb.nb.base}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rule) });
      await waitFor(async () => (await answer(nb.url)).body.startsWith('mocked'), { label: 'the mocked answer' });
      if (edit) {
        edit(path.join(cwd, file));
        await waitFor(async () => (await answer(nb.url)).body.endsWith('again'), { timeoutMs: 30_000, label: 'the reload' });
        await fetch(`${nb.nb.base}/api/clear`, { method: 'POST' });
        await answer(nb.url);
        await check(await nb.nb.waitForRequests((all) => all.length >= 3 && all.every(settled)));
      }
      if (windows) return;
      nb.nb.child.kill(stop);
      await nb.nb.exited;
      await waitFor(() => fetch(nb.url).then(() => false, () => true), { label: 'a free port' });
    } finally {
      await nb.nb.stop();
    }
  }

  it('works with shelf', async (t) => {
    if (!hasPackages) return t.skip('no packages');
    await checkFramework({ command: () => [dart, 'run', 'shelf/server.dart'], cwd: dir, file: 'shelf/server.dart' });
  });

  // It takes a while to install, so CI is without it.
  it('works with Dart Frog', { skip: !frog && 'NETBRIDGE_TEST_DART_FROG is not set' }, async () => {
    const cwd = path.join(dir, 'frog');
    assert.equal(spawnSync(frog, ['create', 'frog'], { cwd: dir }).status, 0);
    fs.cpSync(path.join(SOURCES, 'dart_frog'), cwd, { recursive: true });
    assert.equal(spawnSync(dart, ['pub', 'add', 'http', 'dio'], { cwd }).status, 0);
    const service = String(await freePort());
    await checkFramework({
      command: (port) => inTerminal(frog, 'dev', '--port', port, '--dart-vm-service-port', service),
      cwd,
      file: path.join('routes', 'orders.dart'),
      edit: (file) => fs.writeFileSync(file, `// moved\n${fs.readFileSync(file, 'utf8').replace('second.data}', 'second.data} again')}`),
    });
  });

  // On the device that Flutter has for tests, which needs no phone and no emulator.
  it('works with Flutter', { skip: !flutter && 'NETBRIDGE_TEST_FLUTTER is not set' }, async () => {
    const cwd = path.join(dir, 'flutter');
    assert.equal(spawnSync(flutter, phone ? ['create', '--platforms=android,ios', '--project-name=phone', '.'] : ['pub', 'get'], { cwd }).status, 0);
    // How an Android emulator gets to this machine. An iOS simulator is on it.
    const from = phone?.startsWith('emulator-') ? origin.url.replace('127.0.0.1', '10.0.2.2') : origin.url;
    const tool = path.join(dir, 'flutter.pid');
    const nb = await runCli({ command: [flutter, 'run', '-d', phone ?? 'flutter-tester', '--pid-file', tool, `--dart-define=ORIGIN=${from}`], cwd, env: envOf({ FLUTTER_SUPPRESS_ANALYTICS: 'true' }) });
    try {
      const main = path.join(cwd, 'lib', 'main.dart');
      const check = async (label) => {
        // The first two are the ones that main() makes, before anyone has asked for them.
        const calls = (await nb.waitForRequests((all) => all.filter(settled).length >= 2, label)).sort((a, b) => a.ts - b.ts);
        const lines = fs.readFileSync(main, 'utf8').split('\n');
        for (const [i, text] of ['http.get', '/slow-ish'].entries()) {
          assert.deepEqual([calls[i].stack[0].file, calls[i].stack[0].line], ['lib/main.dart', lines.findIndex((line) => line.includes(text)) + 1]);
        }
      };
      await waitFor(() => /SAW 200 .* ok/.test(nb.output), { timeoutMs: phone ? 900_000 : 90_000, label: 'the app' });
      await check('the first calls');
      const rule = { url: '/json', response: { status: 418, headers: { 'x-mock': 'yes' }, body: 'mocked' } };
      await fetch(`${nb.base}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rule) });
      await waitFor(() => /SAW 418 mocked ok/.test(nb.output), { label: 'the mocked answer' });
      fs.writeFileSync(main, `// moved\n${fs.readFileSync(main, 'utf8')}`);
      const pid = Number(fs.readFileSync(tool, 'utf8'));
      process.kill(pid, 'SIGUSR2'); // a hot restart
      await waitFor(() => /Restarted application/.test(nb.output), { timeoutMs: 60_000, label: 'the restart' });
      await fetch(`${nb.base}/api/clear`, { method: 'POST' });
      // One of the two may have been cleared while it was open.
      await sleep(2500);
      const list = await nb.waitForRequests((all) => all.some(({ url, state }) => url.endsWith('/json') && state === 'done'), 'calls after the restart');
      const at = fs.readFileSync(main, 'utf8').split('\n').findIndex((line) => line.includes('http.get')) + 1;
      assert.equal(list.find(({ url }) => url.endsWith('/json')).stack[0].line, at);
      nb.child.kill('SIGINT');
      await nb.exited;
    } finally {
      await nb.stop();
    }
  });

  it('leaves no files behind', async () => {
    // Of its own: the tests next to this one have files too.
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-dart-'));
    try {
      await under([dart, 'run', 'ends.dart', 'exit'], { env: { TMPDIR: own, TEMP: own, TMP: own } });
      assert.deepEqual(fs.readdirSync(own).filter((name) => name.startsWith('netbridge-dart-')), []);
    } finally {
      fs.rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
