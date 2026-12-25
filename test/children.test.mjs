/**
 * Scripts and programs that give NODE_OPTIONS and the like a value of
 * their own. What they start would be without netbridge, which is loaded by an
 * option or a folder in there.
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
const { pathForCommand, pathForTasks } = require(path.join(DIST, 'front.js'));
const windows = process.platform === 'win32';

describe('NODE_OPTIONS in the script of a shell', () => {
  const name = 'NODE_OPTIONS';
  const inSh = (script) => keepInScript(script, { name, front: 'OURS ' }, 'sh');
  const inCmd = (script) => keepInScript(script, { name, front: 'OURS ' }, 'cmd');

  it('gets our option next to its own', () => {
    assert.equal(inSh('NODE_OPTIONS=--a next dev'), "NODE_OPTIONS='OURS '--a next dev");
    assert.equal(inSh(`NODE_OPTIONS='--a --b' next dev`), `NODE_OPTIONS='OURS ''--a --b' next dev`);
    assert.equal(inSh('A="b c" NODE_OPTIONS="--a $B" next dev'), `A="b c" NODE_OPTIONS='OURS '"--a $B" next dev`);
    assert.equal(inSh('NODE_OPTIONS=$(cat options) next dev'), "NODE_OPTIONS='OURS '$(cat options) next dev");
    const front = `--require "/it's $&/x.js" `;
    assert.equal(keepInScript('NODE_OPTIONS=--a x', { name, front }, 'sh'), `NODE_OPTIONS='--require "/it'\\''s $&/x.js" '--a x`);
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
    assert.equal(keepInScript(script, { name, front: '--require "C:\\\\R&D\\\\preload.js" ' }, 'cmd'), script);
  });
});

describe('PYTHONPATH in the script of a shell', () => {
  const agent = '/it\'s/netbridge/dist/agents/python:';
  const inSh = (script, front = agent) => keepInScript(script, { name: 'PYTHONPATH', front }, 'sh');
  const inCmd = (script, front = 'C:\\a b\\dist\\agents\\python;') => keepInScript(script, { name: 'PYTHONPATH', front }, 'cmd');

  it('gets our folder in front of its own', () => {
    const ours = `'/it'\\''s/netbridge/dist/agents/python:'`;
    assert.equal(inSh('PYTHONPATH=src python app.py'), `PYTHONPATH=${ours}src python app.py`);
    assert.equal(inSh('cd api && A=1 PYTHONPATH="src:../a b" uvicorn app:app'), `cd api && A=1 PYTHONPATH=${ours}"src:../a b" uvicorn app:app`);
    assert.equal(inSh('PYTHONPATH=$PWD/src python app.py'), `PYTHONPATH=${ours}$PWD/src python app.py`);
    // A project may have a folder with such a name too.
    assert.equal(inSh('PYTHONPATH=src python agents/python/app.py'), `PYTHONPATH=${ours}src python agents/python/app.py`);
    assert.equal(inCmd('set PYTHONPATH=src&& python app.py'), 'set PYTHONPATH=C:\\a b\\dist\\agents\\python;src&& python app.py');
  });

  it('is left alone where it is emptied, read, for others or has a netbridge in it', () => {
    const scripts = [
      'PYTHONPATH= python app.py',
      'PYTHONPATH=src:$PYTHONPATH python app.py',
      `PYTHONPATH="\${PYTHONPATH}:src" python app.py`,
      'docker run -e PYTHONPATH=/app image',
      'MY_PYTHONPATH=src python app.py',
      inSh('PYTHONPATH=src python app.py'),
    ];
    for (const script of scripts) assert.equal(inSh(script, '/other/dist/agents/python:'), script);
    for (const script of ['set PYTHONPATH=src;%PYTHONPATH%&& python app.py', inCmd('set PYTHONPATH=src&& python app.py')]) {
      assert.equal(inCmd(script, 'C:\\other\\dist\\agents\\python;'), script);
    }
  });
});

describe('RUBYOPT in the script of a shell', () => {
  const OURS = '-r/netbridge/dist/agents/ruby/_netbridge.rb ';
  const inSh = (script, front = OURS) => keepInScript(script, { name: 'RUBYOPT', front }, 'sh');
  const inCmd = (script, front = '-rC:/netbridge/dist/agents/ruby/_netbridge.rb ') => keepInScript(script, { name: 'RUBYOPT', front }, 'cmd');

  it('gets our option in front of its own', () => {
    assert.equal(inSh('RUBYOPT=-W0 bin/rails server'), `RUBYOPT='${OURS}'-W0 bin/rails server`);
    assert.equal(inSh('cd api && RUBYOPT="-W0 --yjit" bundle exec puma'), `cd api && RUBYOPT='${OURS}'"-W0 --yjit" bundle exec puma`);
    assert.equal(inCmd('set RUBYOPT=-W0&& ruby app.rb'), 'set RUBYOPT=-rC:/netbridge/dist/agents/ruby/_netbridge.rb -W0&& ruby app.rb');
  });

  it('is left alone where it is emptied, read or has a netbridge in it', () => {
    const scripts = ['RUBYOPT= ruby app.rb', 'RUBYOPT="$RUBYOPT -W0" ruby app.rb', inSh('RUBYOPT=-W0 ruby app.rb')];
    for (const script of scripts) assert.equal(inSh(script, '-r/other/dist/agents/ruby/_netbridge.rb '), script);
    const script = inCmd('set RUBYOPT=-W0&& ruby app.rb');
    assert.equal(inCmd(script, '-rC:/other/dist/agents/ruby/_netbridge.rb '), script);
  });
});

describe('PHP_INI_SCAN_DIR in the script of a shell', () => {
  const OURS = '/netbridge/dist/agents/php/ini:';
  const inSh = (script, front = OURS) => keepInScript(script, { name: 'PHP_INI_SCAN_DIR', front }, 'sh');
  const inCmd = (script, front = 'C:\\nb\\dist\\agents\\php\\ini;') => keepInScript(script, { name: 'PHP_INI_SCAN_DIR', front }, 'cmd');

  it('gets our folder in front of its own', () => {
    assert.equal(inSh('PHP_INI_SCAN_DIR=:conf php artisan serve'), `PHP_INI_SCAN_DIR='${OURS}':conf php artisan serve`);
    assert.equal(inCmd('set PHP_INI_SCAN_DIR=conf&& php app.php'), 'set PHP_INI_SCAN_DIR=C:\\nb\\dist\\agents\\php\\ini;conf&& php app.php');
  });

  it('is left alone where it is emptied, read or has a netbridge in it', () => {
    const scripts = ['PHP_INI_SCAN_DIR= php app.php', 'PHP_INI_SCAN_DIR=$PHP_INI_SCAN_DIR:conf php app.php', inSh('PHP_INI_SCAN_DIR=conf php app.php')];
    for (const script of scripts) assert.equal(inSh(script, '/other/dist/agents/php/ini:'), script);
  });
});

describe('DOTNET_STARTUP_HOOKS in the script of a shell', () => {
  const OURS = '/netbridge/dist/agents/dotnet/netbridge-hook.dll:';
  const inSh = (script, front = OURS) => keepInScript(script, { name: 'DOTNET_STARTUP_HOOKS', front }, 'sh');
  const inCmd = (script, front = 'C:\\nb\\dist\\agents\\dotnet\\netbridge-hook.dll;') => keepInScript(script, { name: 'DOTNET_STARTUP_HOOKS', front }, 'cmd');

  it('gets our file in front of its own', () => {
    assert.equal(inSh('cd api && DOTNET_STARTUP_HOOKS=/own/hook.dll dotnet run'), `cd api && DOTNET_STARTUP_HOOKS='${OURS}'/own/hook.dll dotnet run`);
    assert.equal(inCmd('set DOTNET_STARTUP_HOOKS=C:\\own\\hook.dll&& dotnet run'), 'set DOTNET_STARTUP_HOOKS=C:\\nb\\dist\\agents\\dotnet\\netbridge-hook.dll;C:\\own\\hook.dll&& dotnet run');
  });

  it('is left alone where it is emptied, read or has a netbridge in it', () => {
    const scripts = ['DOTNET_STARTUP_HOOKS= dotnet run', 'DOTNET_STARTUP_HOOKS="/own.dll:$DOTNET_STARTUP_HOOKS" dotnet run', inSh('DOTNET_STARTUP_HOOKS=/own.dll dotnet run')];
    for (const script of scripts) assert.equal(inSh(script, '/other/dist/agents/dotnet/netbridge-hook.dll:'), script);
    const script = inCmd('set DOTNET_STARTUP_HOOKS=C:\\own.dll&& dotnet run');
    assert.equal(inCmd(script, 'C:\\other\\dist\\agents\\dotnet\\netbridge-hook.dll;'), script);
  });
});

describe('JAVA_TOOL_OPTIONS in the script of a shell', () => {
  // With quotes of its own if there is a space in there.
  const OURS = '"-javaagent:/net bridge/dist/agents/java/netbridge-agent.jar" ';
  const inSh = (script, front = OURS) => keepInScript(script, { name: 'JAVA_TOOL_OPTIONS', front }, 'sh');
  const inCmd = (script, front = '-javaagent:C:\\nb\\dist\\agents\\java\\netbridge-agent.jar ') => keepInScript(script, { name: 'JAVA_TOOL_OPTIONS', front }, 'cmd');

  it('gets our option in front of its own', () => {
    assert.equal(inSh('cd api && JAVA_TOOL_OPTIONS="-Xmx1g -Da=b" ./gradlew bootRun'), `cd api && JAVA_TOOL_OPTIONS='${OURS}'"-Xmx1g -Da=b" ./gradlew bootRun`);
    assert.equal(inCmd('set JAVA_TOOL_OPTIONS=-Xmx1g&& gradlew bootRun'), 'set JAVA_TOOL_OPTIONS=-javaagent:C:\\nb\\dist\\agents\\java\\netbridge-agent.jar -Xmx1g&& gradlew bootRun');
  });

  it('is left alone where it is emptied, read or has a netbridge in it', () => {
    const scripts = ['JAVA_TOOL_OPTIONS= java -jar app.jar', 'JAVA_TOOL_OPTIONS="$JAVA_TOOL_OPTIONS -Xmx1g" java -jar app.jar', inSh('JAVA_TOOL_OPTIONS=-Xmx1g java -jar app.jar')];
    for (const script of scripts) assert.equal(inSh(script, '-javaagent:/other/dist/agents/java/netbridge-agent.jar '), script);
    const script = inCmd('set JAVA_TOOL_OPTIONS=-Xmx1g&& java -jar app.jar');
    assert.equal(inCmd(script, '-javaagent:C:\\other\\dist\\agents\\java\\netbridge-agent.jar '), script);
  });
});

describe('RUSTC_WRAPPER in the script of a shell', () => {
  const OURS = '/nb/dist/agents/rust/rustc-0a1b2c.sh';
  const inSh = (script, front = OURS) => keepInScript(script, { name: 'RUSTC_WRAPPER', front, other: 'NETBRIDGE_RUSTC_WRAPPER' }, 'sh');

  it('is ours, which calls the one that the script wants', () => {
    assert.equal(inSh('RUSTC_WRAPPER=sccache cargo run'), `RUSTC_WRAPPER='${OURS}' NETBRIDGE_RUSTC_WRAPPER=sccache cargo run`);
    assert.equal(inSh('cd api && RUSTC_WRAPPER="/my bin/sccache" cargo test'), `cd api && RUSTC_WRAPPER='${OURS}' NETBRIDGE_RUSTC_WRAPPER="/my bin/sccache" cargo test`);
    assert.equal(inSh('RUSTC_WRAPPER=a cargo run', "/it's/x.sh"), `RUSTC_WRAPPER='/it'\\''s/x.sh' NETBRIDGE_RUSTC_WRAPPER=a cargo run`);
  });

  it('stays as it is without a value, or with one that has ours in it', () => {
    for (const script of ['RUSTC_WRAPPER= cargo run', 'RUSTC_WRAPPER="$RUSTC_WRAPPER" cargo run', inSh('RUSTC_WRAPPER=sccache cargo run')]) assert.equal(inSh(script), script);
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
    const options = { env: { BUN_INSPECT_PRELOAD: preload, ...env }, encoding: 'utf8', timeout: 20_000 };
    const run = spawnSync(file, ['-e', code, '--', ...args], options);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }

  it('takes itself out of the PATH, and nothing else', () => {
    const link = path.join(dir, 'link');
    fs.symlinkSync(ours, link);
    const paths = [
      [`${ours}:${real}:/bin`, `${real}:/bin`],
      [`/a b:${ours}:${real}`, `/a b:${real}`],
      [`${real}:${ours}`, real],
      [`${ours}::${real}`, `:${real}`],
      [`${ours}2:${ours}:${real}`, `${ours}2:${real}`],
      // Left in there, it would start itself again and again.
      [`${ours}/:${link}:${ours}:${real}`, real],
      [real, real],
    ];
    for (const [PATH, left] of paths) assert.equal(seen({ PATH }).env.PATH, left);
  });

  it('hands on all other variables', () => {
    const PATH = `${ours}:${real}`;
    const node = path.join(real, 'node');
    const own = path.join(ours, 'node');
    const found = seen({ PATH, NODE: own, npm_node_execpath: own, _: own }).env;
    assert.deepEqual([found.NODE, found.npm_node_execpath, found._], [node, node, node]);
    const given = { NODE: '/a', npm_node_execpath: '/b', _: '/c', name: 'd', empty: '' };
    // Most shells drop names like these.
    Object.assign(given, { 'my-port': '3000', 'feature.flag': 'on', 'BASH_FUNC_f%%': '() {  echo\n}' });
    // With these, bash would read a file and stop at the first variable that isn't there.
    fs.writeFileSync(path.join(dir, 'bashenv'), 'exit 3');
    given.BASH_ENV = path.join(dir, 'bashenv');
    const { env } = seen({ PATH, ...given, SHELLOPTS: 'nounset' });
    for (const [name, value] of Object.entries(given)) assert.equal(env[name], value, name);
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

  describe('is only there when it is of use:', () => {
    const OWN = 'NODE_OPTIONS=--inspect node app.js';
    const manifest = (dev, more) => JSON.stringify({ scripts: { dev }, ...more });
    /** A folder with these files, and what `command` gets to see there. */
    function ask(files, inPath) {
      const cwd = fs.mkdtempSync(path.join(dir, 'project-'));
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
        fs.writeFileSync(path.join(cwd, name), text, { mode: 0o755 });
      }
      const PATH = [path.join(cwd, 'node_modules', '.bin'), cwd, dir, real, '/bin'].join(':');
      const now = inPath(PATH, cwd);
      assert.ok(now.endsWith(PATH));
      return now.slice(0, -PATH.length).split(':').filter(Boolean).map((folder) => path.relative(path.join(DIST, 'bin'), folder));
    }
    const command = (files, words, sub = '') => ask(files, (PATH, cwd) => pathForCommand(words.split(' '), PATH, path.join(cwd, sub)));

    it('for a command that runs scripts with NODE_OPTIONS in them', () => {
      const project = { 'package.json': manifest(OWN) };
      assert.deepEqual(command(project, 'bun run dev'), ['node']);
      assert.deepEqual(command({ ...project, 'src/a.js': '' }, 'bun run dev', 'src'), ['node']);
      for (const words of ['./dev.sh', 'dev.sh', 'bash dev.sh']) assert.deepEqual(command({ 'dev.sh': OWN }, words), ['node'], words);
      assert.deepEqual(command({ Makefile: `dev:\n\t${OWN}` }, 'make dev'), ['node']);
      const file = { 'scripts/dev.sh': OWN };
      assert.deepEqual(command({ ...file, 'package.json': manifest('./scripts/dev.sh --fast') }, 'bun run dev'), ['node']);
      assert.deepEqual(command({ ...file, Makefile: 'dev:\n\t@bash scripts/dev.sh' }, 'make dev'), ['node']);
      assert.deepEqual(command({ 'sub/Makefile': `dev:\n\t${OWN}` }, 'make -C sub dev'), ['node']);
      for (const workspaces of [['apps/*'], ['apps/web/'], ['not-there/*', '!apps/old/*', 'apps/*/'], { packages: ['libs/*', 'apps/**/*'] }]) {
        const files = { 'package.json': manifest('bun --filter web dev', { workspaces }), 'apps/web/package.json': manifest(OWN), 'libs/a/package.json': '{' };
        assert.deepEqual(command(files, 'bun run dev'), ['node'], JSON.stringify(workspaces));
      }
    });

    it('not for one that runs others', () => {
      for (const words of ['bun run dev', './dev.sh', 'make dev', 'not-there']) {
        const files = { 'package.json': manifest('node app.js'), 'dev.sh': 'node app.js', Makefile: 'dev:\n\tnode app.js' };
        assert.deepEqual(command(files, words), [], words);
      }
      assert.deepEqual(command({ 'package.json': '{' }, 'bun run dev'), []);
    });

    it('not for one on Node, which has netbridge in it', () => {
      const cli = { cli: '#!/usr/bin/env node\n', flags: '#!/usr/bin/env -S node --no-warnings\n', npm: '#!/bin/bash\n', 'node_modules/.bin/next': '#!/bin/sh\n' };
      const files = { ...cli, 'package.json': manifest(OWN) };
      for (const words of ['cli', './cli', 'flags', 'npm run dev', 'next dev', `${process.execPath} app.js`, 'deno task dev']) {
        assert.deepEqual(command(files, words), [], words);
      }
    });

    it('for Turborepo with Bun as the package manager', () => {
      const files = { 'package.json': manifest('turbo dev', { workspaces: ['apps/*'] }), 'apps/web/package.json': manifest('next dev') };
      const own = { 'apps/api/package.json': manifest(OWN) };
      assert.deepEqual(ask({ ...files, 'bun.lock': '' }, pathForTasks), ['bun']);
      assert.deepEqual(ask({ ...files, ...own, 'bun.lock': '' }, pathForTasks), ['node', 'bun']);
      assert.deepEqual(ask({ ...files, ...own, 'package-lock.json': '' }, pathForTasks), []);
    });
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
    // Only these of its variables may have a folder of netbridge's in them, and PATH that with our `go` where Go is installed.
    fs.writeFileSync(
      path.join(dir, 'app.cjs'),
      `
      const loads = (process.env.NODE_OPTIONS || '').split('--require').length - 1;
      const odd = Object.keys(process.env).filter((name) => process.env[name].replace(${JSON.stringify(path.join(DIST, 'agents', 'go', 'bin'))}, '').includes(${JSON.stringify(DIST)}) && !/^(NODE_OPTIONS|BUN_INSPECT_PRELOAD|PYTHONPATH|RUBYOPT|DOTNET_STARTUP_HOOKS|JAVA_TOOL_OPTIONS|PHP_INI_SCAN_DIR|RUSTC_WRAPPER|NETBRIDGE_PHP_\\w+)$/.test(name));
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
