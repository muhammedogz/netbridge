/**
 * Scripts and programs that give NODE_OPTIONS a value of their own. What they
 * start would be without netbridge, which is loaded by an option in there.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { CLI, ROOT, runCli, settled, startOrigin, waitFor } from './helpers.mjs';

const { keepInScript } = createRequire(import.meta.url)(path.join(ROOT, 'dist', 'children.js'));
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

describe('an app started with a NODE_OPTIONS of its own', () => {
  const OWN = '--max-http-header-size=20000';
  let origin;
  let dir;
  before(async () => {
    origin = await startOrigin();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-own-'));
    // Says whether its option is in force and how often it gets a module to load, and makes a call.
    fs.writeFileSync(
      path.join(dir, 'app.cjs'),
      `
      const loads = (process.env.NODE_OPTIONS || '').split('--require').length - 1;
      console.log(['[app]', process.argv[2], require('http').maxHeaderSize, loads].join(' '));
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
