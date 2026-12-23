/**
 * CLI behavior: --exclude reaching the UI config, option validation, port
 * collision handling, exit status, signal forwarding, preload install, the
 * project's own commands and `netbridge init`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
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

describe('--exclude', () => {
  it('seeds the UI config without affecting capture', async () => {
    const EXCLUDE = ['/gzip', 'method:options'];
    const nb = await runCli({
      args: ['--exclude', EXCLUDE[0], '--exclude', EXCLUDE[1]],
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
    const r = spawnSync(process.execPath, [CLI, '--exclude', '--', process.execPath, '-e', '0'], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--exclude/);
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
    const nb = await runCli({ args: ['--port=0', '--exclude=host:x.test'], command: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'] });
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
    assert.equal(text, before.replace('"next dev",', '"next dev",\n        "dev:netbridge": "netbridge -- npm run dev",'));
    assert.match(stdout, /npm install -D netbridge/);
    assert.match(init('npm', text).stdout, /already exists/);
  });

  it("uses the workspace's package manager", () => {
    init('mono', '{"private":true}', { 'pnpm-lock.yaml': '' });
    const { text, stdout } = init(path.join('mono', 'web'), '{"scripts":{"dev":"vite"},"dependencies":{"netbridge":"*"}}\n');
    assert.equal(JSON.parse(text).scripts['dev:netbridge'], 'netbridge -- pnpm run dev');
    assert.ok(text.endsWith('\n'));
    assert.doesNotMatch(stdout, /install it/);
    const declared = init('declared', '{"packageManager":"yarn@4.1.0","scripts":{"dev":"vite"}}', { 'package-lock.json': '{}' });
    assert.equal(JSON.parse(declared.text).scripts['dev:netbridge'], 'netbridge -- yarn dev');
  });

  it('says what is missing', () => {
    const none = init('no-dev', '{"scripts":{"start":"node ."}}');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no "dev" script/);
    assert.equal(none.text, '{"scripts":{"start":"node ."}}');
    assert.match(init('broken', '{oops').stderr, /not valid JSON/);
  });
});
