/**
 * Scripts and programs that give NODE_OPTIONS a value of their own. What they
 * start would be without netbridge, which is loaded by an option in there.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { CLI, ROOT, runCli, settled, startOrigin, waitFor } from './helpers.mjs';

const DIST = path.join(ROOT, 'dist');
const require = createRequire(import.meta.url);
const { keepInScript } = require(path.join(DIST, 'children.js'));
const { isOnNode } = require(path.join(DIST, 'front.js'));
const windows = process.platform === 'win32';

describe('NODE_OPTIONS in the script of a shell', () => {
  const inSh = (script) => keepInScript(script, 'OURS', 'sh');
  const inCmd = (script) => keepInScript(script, 'OURS', 'cmd');

  it('gets our option next to its own', () => {
    assert.equal(inSh('NODE_OPTIONS=--a next dev'), "NODE_OPTIONS='OURS '--a next dev");
    assert.equal(inSh(`NODE_OPTIONS='--a --b' next dev`), `NODE_OPTIONS='OURS ''--a --b' next dev`);
    assert.equal(inSh('A="b c" NODE_OPTIONS="--a $B" next dev'), `A="b c" NODE_OPTIONS='OURS '"--a $B" next dev`);
    assert.equal(inSh('NODE_OPTIONS=$(cat options) next dev'), "NODE_OPTIONS='OURS '$(cat options) next dev");
    assert.equal(keepInScript('NODE_OPTIONS=--a x', `--require "/it's $&/x.js"`, 'sh'), `NODE_OPTIONS='--require "/it'\\''s $&/x.js" '--a x`);
  });

  it('is found wherever a command starts', () => {
    const before = ['next build && ', 'next build; ', 'next build\n', '(', 'if true; then ', '! ', 'env A=1 ', 'export ', 'exec env '];
    for (const start of before) assert.equal(inSh(`${start}NODE_OPTIONS=--a next dev`), `${start}NODE_OPTIONS='OURS '--a next dev`);
    assert.equal(inSh('NODE_OPTIONS=--a x & NODE_OPTIONS=--b y'), "NODE_OPTIONS='OURS '--a x & NODE_OPTIONS='OURS '--b y");
    assert.equal(inSh("x#y # don't; NODE_OPTIONS=--a\nNODE_OPTIONS=--a next dev"), "x#y # don't; NODE_OPTIONS=--a\nNODE_OPTIONS='OURS '--a next dev");
  });

  it('is left alone where it is not a variable of a command here, is emptied, or gets read', () => {
    const scripts = [
      'docker run -e NODE_OPTIONS=--a image',
      'heroku config:set NODE_OPTIONS=--a',
      'cross-env NODE_OPTIONS=--a next dev',
      'concurrently "NODE_OPTIONS=--a next dev"',
      "echo 'x; NODE_OPTIONS=--a'",
      'MY_NODE_OPTIONS=--a next dev',
      'cat > .env <<END\nNODE_OPTIONS=--a\nEND',
      'NODE_OPTIONS= next dev',
      "NODE_OPTIONS='' next dev",
      'NODE_OPTIONS=" " next dev',
      'unset NODE_OPTIONS; next dev',
      'NODE_OPTIONS="$NODE_OPTIONS --a" next dev',
      // Without quotes, some shells would take ours apart at its space.
      'export NODE_OPTIONS=--a; export NODE_OPTIONS=$NODE_OPTIONS" --b"; next dev',
      `NODE_OPTIONS="--a \${NODE_OPTIONS:-}" next dev`,
    ];
    for (const script of scripts) assert.equal(inSh(script), script);
  });

  it('is found in the way of cmd.exe', () => {
    assert.equal(inCmd('set NODE_OPTIONS=--a&& next dev'), 'set NODE_OPTIONS=OURS --a&& next dev');
    assert.equal(inCmd('"next build && SET "NODE_OPTIONS=--a --b" && next dev"'), '"next build && SET "NODE_OPTIONS=OURS --a --b" && next dev"');
    const scripts = [
      'set NODE_OPTIONS=&& next dev',
      'set "NODE_OPTIONS=" && next dev',
      'set NODE_OPTIONS=%NODE_OPTIONS% --a&& next dev',
      'echo set NODE_OPTIONS=--a',
      'cross-env NODE_OPTIONS=--a next dev',
    ];
    for (const script of scripts) assert.equal(inCmd(script), script);
    // With quotes around the value, cmd.exe would run what comes after the & here.
    const script = 'set "NODE_OPTIONS=--a" && next dev';
    assert.equal(keepInScript(script, '--require "C:\\\\R&D\\\\preload.js"', 'cmd'), script);
  });
});

describe('the script in front of node and bun', { skip: windows && 'not there on Windows' }, () => {
  const real = path.dirname(process.execPath);
  let dir;
  let ours;
  let preload;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-front-'));
    const home = path.join(dir, "it's a $& `folder`");
    ours = path.join(home, 'bin', 'node');
    preload = `${home}/eyJ-_0/../preload.js`;
    fs.cpSync(path.join(DIST, 'bin'), path.join(home, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, 'preload.js'), 'globalThis.loaded = true;');
    fs.symlinkSync(process.execPath, path.join(dir, 'bun')); // Node does for a Bun here
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** What a program sees that was started by it. */
  function seen(env, { args = [], file = path.join(ours, 'node') } = {}) {
    const code = 'console.log(JSON.stringify({ env: process.env, args: process.argv.slice(1), loaded: globalThis.loaded === true }))';
    const run = spawnSync(file, ['-e', code, '--', ...args], { env: { BUN_INSPECT_PRELOAD: preload, ...env }, encoding: 'utf8' });
    return JSON.parse(run.stdout || JSON.stringify(run.stderr));
  }

  it('takes itself out of the variables, and nothing else', () => {
    const paths = [
      [`${ours}:${real}:/bin`, `${real}:/bin`],
      [`/a b:${ours}:${real}`, `/a b:${real}`],
      [`${real}:${ours}`, real],
      [`${ours}::${real}`, `:${real}`],
      [`${ours}2:${ours}:${real}`, `${ours}2:${real}`],
      [real, real],
    ];
    for (const [PATH, left] of paths) assert.equal(seen({ PATH }).env.PATH, left);
    const PATH = `${ours}:${real}`;
    const node = path.join(real, 'node');
    const own = path.join(ours, 'node');
    const found = seen({ PATH, NODE: own, npm_node_execpath: own, _: own }).env;
    assert.deepEqual([found.NODE, found.npm_node_execpath, found._], [node, node, node]);
    const others = seen({ PATH, NODE: '/a', npm_node_execpath: '/b', _: '/c' }).env;
    assert.deepEqual([others.NODE, others.npm_node_execpath, others._], ['/a', '/b', '/c']);
  });

  it('adds our option to a value without it, unless that is empty', () => {
    const PATH = `${ours}:${real}`;
    const added = seen({ PATH, NODE_OPTIONS: '--no-warnings' });
    assert.deepEqual([added.env.NODE_OPTIONS, added.loaded], [`--no-warnings --require "${preload}"`, true]);
    assert.equal(seen({ PATH, NODE_OPTIONS: added.env.NODE_OPTIONS }).env.NODE_OPTIONS, added.env.NODE_OPTIONS);
    for (const NODE_OPTIONS of ['', ' ', undefined]) assert.equal(seen({ PATH, NODE_OPTIONS }).env.NODE_OPTIONS, NODE_OPTIONS);
    // A preload that somebody else has for Bun is none for Node.
    assert.equal(seen({ PATH, NODE_OPTIONS: '--no-warnings', BUN_INSPECT_PRELOAD: '/own.js' }).env.NODE_OPTIONS, '--no-warnings');
  });

  it('gets the variable for Bun from that option', () => {
    const bun = path.join(ours, '..', 'bun');
    const start = (env) => seen({ PATH: `${bun}:${dir}`, BUN_INSPECT_PRELOAD: undefined, ...env }, { file: path.join(bun, 'bun') }).env;
    for (const NODE_OPTIONS of [`--require "${preload}"`, `--no-warnings --require "${preload}" --no-deprecation`]) {
      assert.deepEqual([start({ NODE_OPTIONS }).BUN_INSPECT_PRELOAD, start({ NODE_OPTIONS }).NODE_OPTIONS], [preload, NODE_OPTIONS]);
      assert.equal(start({ NODE_OPTIONS, BUN_INSPECT_PRELOAD: '/own.js' }).BUN_INSPECT_PRELOAD, '/own.js');
    }
    assert.equal(start({ NODE_OPTIONS: '--no-warnings' }).BUN_INSPECT_PRELOAD, undefined);
    assert.equal(start({}).PATH, dir);
  });

  it('hands on arguments, the exit code and signals', () => {
    const args = ['a b', '', '*', '"q" $HOME \\n', "it's", 'two\nlines', '--inspect'];
    assert.deepEqual(seen({ PATH: real }, { args }).args, args);
    const end = (code) => spawnSync(path.join(ours, 'node'), ['-e', code]);
    assert.equal(end('process.exit(7)').status, 7);
    assert.equal(end("process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000)").signal, 'SIGTERM');
  });

  it('is only there for commands that do not run on Node', () => {
    const bin = path.join(dir, 'node_modules', '.bin');
    fs.mkdirSync(bin, { recursive: true });
    const files = { cli: '#!/usr/bin/env node\n', 'cli-with-flags': '#!/usr/bin/env -S node --no-warnings\n', 'dev.sh': '#!/bin/sh\nnode x\n', npm: '#!/bin/bash\n' };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'next'), '#!/bin/sh\nexec node next\n', { mode: 0o755 });
    const PATH = [bin, dir, '/bin'].join(':');
    for (const command of ['cli', 'cli-with-flags', 'npm', 'next', process.execPath, path.join(dir, 'cli')]) assert.equal(isOnNode(command, PATH), true, command);
    for (const command of ['dev.sh', 'sh', path.join(dir, 'dev.sh'), 'not-installed', 'A=1']) assert.equal(isOnNode(command, PATH), false, command);
  });
});

describe('an app started with a NODE_OPTIONS of its own', () => {
  const OWN = '--max-http-header-size=20000';
  let origin;
  let dir;
  before(async () => {
    origin = await startOrigin();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-own-'));
    // Says whether its option is in force and how often it gets a module to load, and makes a call.
    // Only two of its variables may have a folder of netbridge's in them.
    fs.writeFileSync(
      path.join(dir, 'app.cjs'),
      `
      const loads = (process.env.NODE_OPTIONS || '').split('--require').length - 1;
      const odd = Object.keys(process.env).filter((name) => process.env[name].includes(${JSON.stringify(DIST)}) && !/^(NODE_OPTIONS|BUN_INSPECT_PRELOAD)$/.test(name));
      console.log(['[app]', process.argv[2], require('http').maxHeaderSize, loads, ...odd].join(' '));
      fetch(process.env.ORIGIN + '/json?' + process.argv[2]).then((res) => res.text());
    `
    );
    const dev = windows ? `set NODE_OPTIONS=${OWN}&& node app.cjs dev` : `NODE_OPTIONS=${OWN} node app.cjs dev`;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, scripts: { dev } }));
  });
  after(async () => {
    await origin?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** Run a command to its end; resolves with what its apps said, and whose calls netbridge has. */
  async function run(command) {
    const nb = await runCli({ args: ['--keep-open'], command, env: { ORIGIN: origin.url }, cwd: dir });
    try {
      await waitFor(() => nb.output.includes('the command ended'), { label: `the end of the command\n${nb.output}` });
      const list = await nb.waitForRequests((l) => l.length > 0 && l.every(settled), `settled calls\n${nb.output}`);
      const said = [...nb.output.matchAll(/^\[app\] (.*)$/gm)].map((m) => m[1].trim());
      return { said: said.sort(), calls: list.map((r) => new URL(r.url).search.slice(1)).sort(), output: nb.output };
    } finally {
      await nb.stop();
    }
  }

  it('by npm is captured', async () => {
    const { said, calls } = await run(['npm', 'run', 'dev']);
    assert.deepEqual([said, calls], [['dev 20000 1'], ['dev']]);
  });

  it('in a shell file or by make is captured', { skip: windows }, async () => {
    fs.writeFileSync(path.join(dir, 'dev.sh'), `#!/bin/sh\nNODE_OPTIONS=${OWN} node app.cjs file\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'Makefile'), `dev:\n\tNODE_OPTIONS=${OWN} node app.cjs make\n`);
    const [byFile, byMake] = await Promise.all([run(['./dev.sh']), run(['make', 'dev'])]);
    assert.deepEqual([byFile.said, byFile.calls], [['file 20000 1'], ['file']]);
    assert.deepEqual([byMake.said, byMake.calls], [['make 20000 1'], ['make']]);
  });

  it('by a program is captured, unless that takes all options out', async () => {
    fs.writeFileSync(
      path.join(dir, 'start.cjs'),
      `
      const { spawn } = require('child_process');
      const node = JSON.stringify(process.execPath);
      const script = ${windows} ? 'set "NODE_OPTIONS=${OWN}" && ' + node + ' app.cjs shell' : "NODE_OPTIONS='${OWN}' " + node + ' app.cjs shell';
      const shell = spawn(script, { shell: true, stdio: 'inherit' });
      console.log('[command] ' + shell.spawnargs.at(-1));
      const start = (name, NODE_OPTIONS) =>
        spawn(process.execPath, ['app.cjs', name], { env: { ...process.env, NODE_OPTIONS }, stdio: 'inherit' });
      start('program', '${OWN}');
      start('emptied', '');
    `
    );
    const { said, calls, output } = await run([process.execPath, 'start.cjs']);
    assert.deepEqual(said, ['emptied 16384 0', 'program 20000 1', 'shell 20000 1']);
    assert.deepEqual(calls, ['program', 'shell']);
    // The program sees the command as it wrote it.
    assert.match(output, /^\[command\] (?!.*--require).*max-http-header-size=20000["']? /m);
  });

  it('by netbridge is captured once, also by one inside of another', { skip: windows }, async () => {
    const script = ['sh', '-c', `NODE_OPTIONS=${OWN} "${process.execPath}" app.cjs shell`];
    const { said, calls } = await run(script);
    assert.deepEqual([said, calls], [['shell 20000 1'], ['shell']]);
    const nb = await runCli({ command: [process.execPath, CLI, '--port', '0', '--', ...script], env: { ORIGIN: origin.url }, cwd: dir });
    await nb.exited;
    assert.match(nb.output, /^\[app\] shell 20000 1$/m, nb.output);
  });
});
