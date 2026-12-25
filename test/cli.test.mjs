/**
 * CLI behavior: --hide reaching the UI config, option validation, port
 * collision handling, exit status, signal forwarding, preload install, the
 * project's own commands and `netbridge init`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { CLI, FIXTURES, ROOT, runCli, settled, startOrigin, waitFor } from './helpers.mjs';

let origin;
before(async () => {
  origin = await startOrigin();
});
after(async () => {
  await origin?.close();
});

describe('version', () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  it('prints it with --version', () => {
    const r = spawnSync(process.execPath, [CLI, '--version'], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), version);
  });

  it('shows it in the start banner and to the UI', async () => {
    const nb = await runCli({ command: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'] });
    try {
      assert.match(nb.output, new RegExp(`netbridge v${version.replace(/\./g, '\\.')} {2}UI`));
      assert.equal((await (await fetch(`${nb.base}/api/config`)).json()).version, version);
    } finally {
      await nb.stop();
    }
  });
});

describe('--hide', () => {
  it('seeds the UI config without affecting capture', async () => {
    const EXCLUDE = ['/gzip', 'method:options'];
    const nb = await runCli({
      args: ['--hide', EXCLUDE[0], '--hide', EXCLUDE[1]],
      command: [process.execPath, path.join(FIXTURES, 'basic.mjs')],
      env: { TARGET_ORIGIN: origin.url },
    });
    try {
      const config = await (await fetch(`${nb.base}/api/config`)).json();
      assert.deepEqual(config.exclude, EXCLUDE);
      assert.equal(typeof config.startedAt, 'number');
      const list = await nb.waitForRequests((l) => l.length >= 5 && l.every(settled));
      assert.ok(list.some((r) => r.url.endsWith('/gzip')), 'excluded request still captured');
    } finally {
      await nb.stop();
    }
  });

  it('rejects a missing pattern', () => {
    const r = spawnSync(process.execPath, [CLI, '--hide', '--', process.execPath, '-e', '0'], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--hide/);
  });
});

describe('--port', () => {
  it('rejects an invalid value', () => {
    const r = spawnSync(process.execPath, [CLI, '--port', 'abc', '--', process.execPath, '-e', '0'], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--port/);
  });

  it('moves past a busy port and sends events only to its own collector', async () => {
    let leakedIngests = 0;
    const blocker = http.createServer((req, res) => {
      if (req.url === '/ingest') leakedIngests += 1;
      res.writeHead(204).end();
    });
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const busy = blocker.address().port;
    const nb = await runCli({
      args: ['--port', String(busy)],
      command: [process.execPath, path.join(FIXTURES, 'basic.mjs')],
      env: { TARGET_ORIGIN: origin.url },
    });
    try {
      assert.notEqual(nb.port, busy, 'printed url uses the real port');
      await nb.waitForRequests((l) => l.length >= 4);
      assert.equal(leakedIngests, 0, 'no events leaked to the busy port');
    } finally {
      await nb.stop();
      blocker.close();
    }
  });
});

describe('options', () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

  it('take their value after a "=" too', async () => {
    const nb = await runCli({ args: ['--port=0', '--hide=host:x.test'], command: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'] });
    try {
      assert.deepEqual((await (await fetch(`${nb.base}/api/config`)).json()).exclude, ['host:x.test']);
    } finally {
      await nb.stop();
    }
  });

  it('of the command go after it', () => {
    const wrong = run('--watch', 'node', 'x.js');
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /unknown option --watch\. Options of your own command go after it/);
    const right = run('--port', '0', process.execPath, '-p', 'process.argv.length', '--', '--port', 'x');
    assert.equal(right.status, 0);
    assert.equal(right.stdout.trim(), '3');
  });

  it('for sizes are checked', () => {
    const env = { ...process.env, NETBRIDGE_BODY_LIMIT: 'lots' };
    const r = spawnSync(process.execPath, [CLI, '--port', '0', process.execPath, '-e', '0'], { encoding: 'utf8', env });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /NETBRIDGE_BODY_LIMIT=lots is not a size/);
  });
});

describe('exit status', () => {
  it("passes the command's exit code through", async () => {
    const nb = await runCli({ command: [process.execPath, '-e', 'process.exit(3)'], waitForUrl: false });
    assert.equal((await nb.exited).code, 3);
  });

  it('exits 128+n when the command is killed by a signal', { skip: process.platform === 'win32' }, async () => {
    const nb = await runCli({
      command: [process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')"],
      waitForUrl: false,
    });
    assert.equal((await nb.exited).code, 143);
  });
});

describe('signals', { skip: process.platform === 'win32' }, () => {
  it('forwards those only some tools send, and ends like the command', async () => {
    for (const sig of ['SIGHUP', 'SIGUSR2']) {
      const nb = await runCli({ command: [process.execPath, path.join(FIXTURES, 'signals.mjs')] });
      await waitFor(() => nb.output.includes('[signals] ready'));
      nb.child.kill(sig);
      assert.equal((await nb.exited).code, 128 + os.constants.signals[sig], sig);
    }
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    it(`forwards ${sig} exactly once when not run from a terminal`, async () => {
      const nb = await runCli({ command: [process.execPath, path.join(FIXTURES, 'signals.mjs')] });
      await waitFor(() => nb.output.includes('[signals] ready'));
      nb.child.kill(sig);
      const { code } = await nb.exited;
      assert.equal(code, 0);
      assert.equal(nb.output.match(/\[signals\] got/g)?.length, 1, nb.output);
    });
  }
});

describe('preload path', () => {
  // NODE_OPTIONS treats a backslash inside quotes as an escape, so an
  // unescaped Windows path (C:\Users\...) never loads. Linux can hold the same
  // characters in a directory name, so install a copy of the package there.
  it('loads from a path with backslashes, spaces and quotes', { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nb \\ "quoted" it's `));
    try {
      for (const part of ['dist', 'ui', 'package.json']) {
        fs.cpSync(path.join(ROOT, part), path.join(dir, part), { recursive: true });
      }
      const app = path.join(FIXTURES, 'basic.mjs');
      // The second one has it in a script too, next to an option of its own.
      for (const command of [[process.execPath, app], ['sh', '-c', `NODE_OPTIONS=--no-warnings "${process.execPath}" "${app}"`]]) {
        const nb = await runCli({ cli: path.join(dir, 'dist', 'cli.js'), command, env: { TARGET_ORIGIN: origin.url } });
        try {
          const list = await nb.waitForRequests((l) => l.length >= 5 && l.every(settled), `calls of ${command[0]}\n${nb.output}`);
          assert.ok(list.length >= 5);
        } finally {
          await nb.stop();
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('arguments', () => {
  it('reach the command exactly, spaces, quotes and line breaks included', async () => {
    const args = ['a b', 'say "hi"', 'x&y', 'two\nlines', ''];
    const nb = await runCli({
      command: [process.execPath, '-e', 'console.log("ARGV=" + JSON.stringify(process.argv.slice(1)))', ...args],
      waitForUrl: false,
    });
    await nb.exited;
    assert.ok(nb.output.includes(`ARGV=${JSON.stringify(args)}`), nb.output);
  });
});

describe('commands of the project', () => {
  it('are found in node_modules/.bin, from a folder below as well', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bin-'));
    try {
      const bin = path.join(root, 'node_modules', '.bin');
      const below = path.join(root, 'packages', 'web');
      fs.mkdirSync(bin, { recursive: true });
      fs.mkdirSync(below, { recursive: true });
      // The way npm writes it: a script, which on Windows only cmd.exe can run.
      if (process.platform === 'win32') {
        fs.writeFileSync(path.join(bin, 'nb-test-dev.cmd'), `@"${process.execPath}" "%~dp0\\dev.js" %*\r\n`);
      } else {
        fs.writeFileSync(path.join(bin, 'nb-test-dev'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/dev.js" "$@"\n`, { mode: 0o755 });
      }
      const real = (dir) => fs.realpathSync.native(dir);
      fs.writeFileSync(
        path.join(bin, 'dev.js'),
        "console.log('DEV=' + JSON.stringify([require('fs').realpathSync.native('.'), ...process.argv.slice(2)]))"
      );
      const nb = await runCli({ command: ['nb-test-dev', 'a b', 'x&y'], cwd: below, waitForUrl: false });
      assert.equal((await nb.exited).code, 0, nb.output);
      assert.ok(nb.output.includes(`DEV=${JSON.stringify([real(below), 'a b', 'x&y'])}`), nb.output);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});

describe('what to run', () => {
  let root;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-what-'));
  });
  after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  /** A project with these files. A program is a file that says what it was started with. */
  function project(name, files, programs = []) {
    const dir = path.join(root, name);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    for (const file of programs) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), `#!/bin/sh\necho "RAN ${file} $*"\n`, { mode: 0o755 });
    }
    return dir;
  }
  const run = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [CLI, '--port', '0', ...args], { cwd, encoding: 'utf8', env: { ...process.env, BROWSER: 'none' } });
    return { ...r, ran: /^RAN (.*)/m.exec(r.stdout)?.[1]?.trim() };
  };
  const scripts = (all) => ({ 'say.js': "console.log('RAN ' + process.argv.slice(2).join(' '))", 'package-lock.json': '{}', 'package.json': JSON.stringify({ scripts: all }) });
  const says = (text) => `node say.js ${text}`;

  it('is the dev command of the project if nothing is said', () => {
    const { status, ran, stderr } = run(project('dev', scripts({ build: says('build'), dev: says('dev') })));
    assert.deepEqual([status, ran], [0, 'dev'], stderr);
    assert.match(stderr, /running: npm run dev {2}\(from package\.json\)/);
    const own = run(project('own', scripts({ dev: 'netbridge npm run start', start: says('start') })));
    assert.equal(own.ran, 'start', 'not one that starts netbridge again');
  });

  it('is known for projects in other languages', { skip: process.platform === 'win32' }, () => {
    const { devCommands } = createRequire(import.meta.url)('../dist/project.js');
    const of = (name, files, programs) => devCommands(project(name, files, programs), '').map(({ command }) => command.join(' '));
    assert.deepEqual(of('django', { 'manage.py': '' }), ['python manage.py runserver']);
    assert.deepEqual(of('venv', { 'manage.py': '' }, ['.venv/bin/python']), ['.venv/bin/python manage.py runserver']);
    assert.deepEqual(of('rails', scripts({ dev: 'x' }), ['bin/rails', 'bin/dev']), ['bin/dev']);
    assert.deepEqual(of('rails-only', {}, ['bin/rails']), ['bin/rails server']);
    assert.deepEqual(of('gradle', { 'build.gradle.kts': 'id("org.springframework.boot") version "4.0.0"' }, ['gradlew']), ['./gradlew bootRun']);
    assert.deepEqual(of('ktor', { 'build.gradle.kts': 'id("io.ktor.plugin") version "3.0.0"' }), ['gradle run']);
    assert.deepEqual(of('maven', { 'pom.xml': '<artifactId>spring-boot-maven-plugin</artifactId>' }, ['mvnw']), ['./mvnw spring-boot:run']);
    assert.deepEqual(of('dotnet', { 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web">' }), ['dotnet watch']);
    assert.deepEqual(of('library', { 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk">' }), []);
    assert.deepEqual(of('flutter', { 'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter\n' }), ['flutter run']);
    assert.deepEqual(of('dart', { 'pubspec.yaml': 'name: x\n', 'bin/server.dart': '' }), ['dart run bin/server.dart']);
    assert.deepEqual(of('fastapi', { 'pyproject.toml': 'dependencies = ["httpx", "fastapi[standard]>=0.115"]', 'uv.lock': '', 'app/main.py': '' }), ['uv run fastapi dev']);
    assert.deepEqual(of('uvicorn', { 'requirements.txt': 'httpx\nfastapi==0.115\nuvicorn\n', 'app/main.py': '' }, ['.venv/bin/uvicorn']), ['.venv/bin/uvicorn app.main:app --reload']);
    assert.deepEqual(of('flask', { 'requirements.txt': 'Flask>=3\n', 'app.py': '' }), ['flask run --debug']);
    assert.deepEqual(of('factory', { 'pyproject.toml': 'flask = "^3"\n', 'poetry.lock': '', 'app/__init__.py': '' }), ['poetry run flask --app app run --debug']);
    assert.deepEqual(of('rack', { 'config.ru': '', Gemfile: "gem 'sinatra'\ngem 'puma'\n" }), ['bundle exec puma']);
    assert.deepEqual(of('quarkus', { 'pom.xml': '<artifactId>quarkus-maven-plugin</artifactId>' }), ['mvn quarkus:dev']);
    assert.deepEqual(of('go', { 'go.mod': 'module x\n', 'main.go': '' }), ['go run .']);
    assert.deepEqual(of('go-cmd', { 'go.mod': 'module x\n', 'cmd/api/main.go': '', 'cmd/worker/main.go': '' }), ['go run ./cmd/api', 'go run ./cmd/worker']);
    assert.deepEqual(of('air', { 'go.mod': 'module x\n', 'main.go': '', '.air.toml': '' }), ['air']);
    assert.deepEqual(of('rust', { 'Cargo.toml': '', 'src/main.rs': '' }), ['cargo run']);
    assert.deepEqual(of('laravel', { ...scripts({ dev: 'vite' }), artisan: '', 'composer.json': '{"scripts":{"dev":["x"]}}' }), ['composer run dev']);
    assert.deepEqual(of('laravel-old', { artisan: '', 'composer.json': '{}' }), ['php artisan serve']);
    assert.deepEqual(of('symfony', { 'bin/console': '', 'public/index.php': '', 'composer.json': '{}' }), ['php -S localhost:8000 -t public']);
  });

  it('is looked for in a Makefile, and then by the names of files', { skip: process.platform === 'win32' }, () => {
    const { devCommands } = createRequire(import.meta.url)('../dist/project.js');
    const of = (name, files, programs) => devCommands(project(name, files, programs), '').map(({ command }) => command.join(' '));
    assert.deepEqual(of('make', { Makefile: 'run := x\nbuild:\n\tx\ndev: build\n\tx\n', 'main.py': '' }), ['make dev']);
    assert.deepEqual(of('make-build', { Makefile: 'run := x\nserve = a:b\nstart ?= c:d\nbuild:\n\tx\n', 'main.py': '' }), ['python main.py']);
    assert.deepEqual(of('just', { justfile: "serve port='80':\n  x\n" }), ['just serve']);
    assert.deepEqual(of('framework-first', { Makefile: 'dev:\n\tx\n', 'manage.py': '' }), ['python manage.py runserver']);
    assert.deepEqual(of('file-js', { 'package.json': '{}', 'server.js': '', 'index.js': '' }), ['node server.js']);
    assert.deepEqual(of('file-ts', { 'index.ts': '', 'bun.lock': '' }), ['bun index.ts']);
    assert.deepEqual(of('file-php', { 'index.php': '' }), ['php -S localhost:8000']);
  });

  it('has to be said if there is nothing, or more than one', () => {
    const none = run(project('none', { 'readme.txt': '' }));
    assert.equal(none.status, 1);
    assert.match(none.stderr, /Say what to run: {2}netbridge <command>/);
    const below = run(project('below', { 'backend/manage.py': '', 'docs/manage.py': '', 'web/package.json': '{"scripts":{"dev":"x"}}' }));
    assert.equal(below.status, 1);
    assert.match(below.stderr, /But there is in backend\/, web\/\. Try: {2}cd backend && netbridge\n/);
    const two = run(project('two', { ...scripts({ dev: 'x' }), 'manage.py': '' }));
    assert.equal(two.status, 1);
    assert.match(two.stderr, /netbridge npm run dev\n {2}netbridge \S+ manage\.py runserver/);
  });

  it('can be a script of package.json, by its name', () => {
    const dir = project('named', scripts({ build: says('build'), other: says('script') }), process.platform === 'win32' ? [] : ['node_modules/.bin/other']);
    assert.equal(run(dir, 'build').ran, 'build');
    assert.equal(run(dir, 'build', '--port', 'x').ran, 'build --port x');
    assert.equal(run(dir, 'other').ran, 'script');
    if (process.platform !== 'win32') assert.equal(run(dir, 'other', 'x').ran, 'node_modules/.bin/other x', 'a program comes first if it is given arguments');
  });

  it('can be a line for the shell', () => {
    const { stdout, status } = run(root, 'echo one&& echo two');
    assert.deepEqual([status, stdout.split(/\s+/).filter(Boolean)], [0, ['one', 'two']]);
  });

  it('is not started if it is not there, and the message helps', { skip: process.platform === 'win32' && 'the shell says it there' }, () => {
    const dir = project('typo', { ...scripts({ build: 'x' }), 'server.js': '', 'run.xyz': '' }, ['node_modules/.bin/next']);
    const why = (...args) => {
      const { status, stderr } = run(dir, ...args);
      assert.equal(status, 127);
      assert.doesNotMatch(stderr, /UI/);
      return stderr.trim();
    };
    assert.equal(why('nxt', 'dev'), '[netbridge] command not found: nxt. Did you mean:  netbridge next dev');
    assert.equal(why('biuld'), '[netbridge] command not found: biuld. Did you mean:  netbridge build');
    assert.equal(why('nothing-like-it'), '[netbridge] command not found: nothing-like-it');
    assert.equal(why('server.js', '-x'), '[netbridge] server.js is a file, not a command. Did you mean:  netbridge node server.js -x');
    assert.equal(why('./run.xyz'), "[netbridge] ./run.xyz can't be executed. Try:  chmod +x ./run.xyz");
  });

  it('opens the UI with --open', { skip: process.platform === 'win32' }, async () => {
    const dir = project('open', {}, []);
    fs.mkdirSync(dir, { recursive: true });
    const [browser, opened] = ['browser', 'opened'].map((name) => path.join(dir, name));
    fs.writeFileSync(browser, `#!/bin/sh\necho "$1" > "${opened}"\n`, { mode: 0o755 });
    const nb = await runCli({ args: ['--open'], command: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], env: { BROWSER: browser } });
    try {
      await waitFor(() => fs.readFileSync(opened, 'utf8').trim() === `http://localhost:${nb.port}`, { label: 'the browser' });
    } finally {
      await nb.stop();
    }
  });
});

/** Runs it in a terminal, which script(1) makes. */
describe('in a terminal', { skip: process.platform !== 'linux' || spawnSync('script', ['--version']).status !== 0 ? 'needs script(1) of util-linux' : false }, () => {
  function terminal(args, env = {}) {
    const line = [process.execPath, CLI, '--port', '0', ...args].map((word) => `'${word}'`).join(' ');
    const { CI, NETBRIDGE_QUIET, ...rest } = process.env;
    const child = spawn('script', ['-qec', line, '/dev/null'], { env: { ...rest, ORIGIN: origin.url, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    const run = { child, output: '', exited: new Promise((resolve) => child.on('exit', resolve)) };
    child.stdout.setEncoding('utf8').on('data', (text) => (run.output += text));
    return run;
  }
  const calling = (more = '') => [process.execPath, '-e', `fetch(process.env.ORIGIN + "/json?secret=1").then((r) => r.text()).then(() => { ${more} })`];

  it('the UI stays up after a script that made calls, until Ctrl+C', async () => {
    const run = terminal(calling('process.exitCode = 3'));
    await waitFor(() => /stay at http:\/\/localhost:\d+ until Ctrl\+C/.test(run.output), { label: `the message\n${run.output}` });
    assert.match(run.output, /first call: GET http:\/\/127\.0\.0\.1:\d+\/json → http:\/\/localhost:\d+/);
    assert.equal(run.output.match(/first call/g).length, 1);
    const [, port] = /localhost:(\d+) until/.exec(run.output);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/requests`)).json()).length, 1);
    run.child.stdin.write('\x03');
    assert.equal(await run.exited, 3, 'and it ends with what the command ended with');
  });

  it('a url in a message has nothing in it that the terminal would act on', async () => {
    const call = '{ id: "1", phase: "start", ts: 1, pid: 1, source: "http", method: "GET", url: "http://a.test/\\u001b]0;title\\u0007\\u009b2J/ş" }';
    const run = terminal(['--no-keep-open', process.execPath, '-e', `fetch("http://127.0.0.1:" + process.env.NETBRIDGE_PORT + "/ingest", { method: "POST", headers: { "x-netbridge-token": process.env.NETBRIDGE_TOKEN }, body: JSON.stringify(${call}) })`]);
    assert.equal(await run.exited, 0);
    assert.match(run.output, /first call: GET http:\/\/a\.test\/\]0;title2J\/ş → http:/);
  });

  it('it goes with the command where nobody wants to look', async () => {
    for (const [args, env] of [[['--no-keep-open', ...calling()]], [calling(), { CI: '1' }]]) {
      const run = terminal(args, env);
      assert.equal(await run.exited, 0);
      assert.doesNotMatch(run.output, /until Ctrl/);
    }
    const none = terminal([process.execPath, '-e', '0']);
    assert.equal(await none.exited, 0);
    assert.match(none.output, /no HTTP calls seen/);
    const message = `JSON.stringify({ kind: "unseen", client: "pycurl" })`;
    const unseen = terminal([process.execPath, '-e', `fetch("http://127.0.0.1:" + process.env.NETBRIDGE_PORT + "/ingest", { method: "POST", headers: { "x-netbridge-token": process.env.NETBRIDGE_TOKEN }, body: ${message} })`]);
    assert.equal(await unseen.exited, 0);
    assert.match(unseen.output, /the app makes calls with pycurl, which netbridge can't see yet: https:/);
    assert.doesNotMatch(unseen.output, /no HTTP calls seen/);
    const server = terminal([process.execPath, '-e', 'const s = require("http").createServer().listen(0, () => fetch(process.env.ORIGIN + "/json").then((r) => r.text()).then(() => setTimeout(() => process.exit(0), 300)))']);
    assert.equal(await server.exited, 0);
    assert.doesNotMatch(server.output, /until Ctrl/);
  });
});

describe('netbridge init', () => {
  let root;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-init-'));
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Run it on a package.json; resolves with the file it leaves and what it says. */
  function init(name, text, files = {}) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), text);
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
    const r = spawnSync(process.execPath, [CLI, 'init'], { cwd: dir, encoding: 'utf8' });
    return { ...r, dir, text: fs.readFileSync(path.join(dir, 'package.json'), 'utf8') };
  }

  it('adds one line, and leaves the rest of package.json as it is written', () => {
    const before = '{\n    "name": "shop",\n    "files": ["a", "b"],\n    "scripts": {\n        "dev": "next dev",\n        "test": "x"\n    }\n}';
    const { status, text, stdout } = init('npm', before);
    assert.equal(status, 0);
    assert.equal(text, before.replace('"next dev",', '"next dev",\n        "dev:netbridge": "netbridge npm run dev",'));
    assert.match(stdout, /npm install -D netbridge/);
    assert.match(init('npm', text).stdout, /already exists/);
  });

  it("uses the workspace's package manager", () => {
    init('mono', '{"private":true}', { 'pnpm-lock.yaml': '' });
    const { text, stdout } = init(path.join('mono', 'web'), '{"scripts":{"dev":"vite"},"dependencies":{"netbridge":"*"}}\n');
    assert.equal(JSON.parse(text).scripts['dev:netbridge'], 'netbridge pnpm run dev');
    assert.ok(text.endsWith('\n'));
    assert.doesNotMatch(stdout, /install it/);
    const declared = init('declared', '{"packageManager":"yarn@4.1.0","scripts":{"dev":"vite"}}', { 'package-lock.json': '{}' });
    assert.equal(JSON.parse(declared.text).scripts['dev:netbridge'], 'netbridge yarn dev');
  });

  it('says what is missing', () => {
    const none = init('no-dev', '{"scripts":{"start":"node ."}}');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no "dev" script/);
    assert.equal(none.text, '{"scripts":{"start":"node ."}}');
    assert.match(init('broken', '{oops').stderr, /not valid JSON/);
  });
});
