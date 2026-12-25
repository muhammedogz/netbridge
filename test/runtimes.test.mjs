/**
 * Apps on Bun and Deno. They must not notice netbridge either, and their
 * calls have to be in the list, each under the request it was made for. The
 * tests of a runtime that isn't installed are left out.
 *
 * More of the suite runs on them with NETBRIDGE_TEST_RUNTIME, see ci.yml.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { CLI, end, FIXTURES, ROOT, runCli, settled, waitFor } from './helpers.mjs';
import { startOddOrigin } from './odd-origin.mjs';

// Cases that older versions never finish or end differently each time, with
// netbridge or without, and the first version that has `module.SourceMap`.
const RUNTIMES = {
  bun: {
    command: ['bun'],
    flawedBefore: ['1.4.0', ['a WebSocket handshake', 'a call given up', 'a download the app takes its time with']],
    mapsSince: '1.3.0',
  },
  deno: {
    command: ['deno', 'run', '-A'],
    flawedBefore: ['2.7.14', ['an answer before the upload is over', 'a connection lost in the middle of a body']],
    mapsSince: '2.8.0',
  },
};
const versionOf = (name) => /\d+\.\d+\.\d+/.exec(spawnSync(name, ['--version'], { encoding: 'utf8' }).stdout ?? '')?.[0];
const isOlder = (version, than) => version.localeCompare(than, undefined, { numeric: true }) < 0;

const dirs = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A folder with these files. */
function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-runtimes-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

/** Start a command without netbridge. */
function start(command, env, cwd) {
  const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { child, output: '', ended: new Promise((resolve) => child.on('close', resolve)) };
  child.stdout.on('data', (c) => (run.output += c));
  child.stderr.on('data', (c) => (run.output += c));
  return run;
}

/** Run a command to its end under netbridge. Resolves with its calls by the name in their url, and all it printed. */
async function callsOf(command, options, count) {
  const nb = await runCli({ args: ['--keep-open'], command, ...options });
  try {
    await waitFor(() => nb.output.includes('the command ended'), { timeoutMs: 30_000, label: `the end of the command\n${nb.output}` });
    const list = await nb.waitForRequests((l) => l.length >= count && l.every(settled), `${count} settled calls\n${nb.output}`);
    return { calls: Object.fromEntries(list.map((e) => [/\bcase=([\w-]+)/.exec(e.url)?.[1], e])), output: nb.output };
  } finally {
    await nb.stop();
  }
}

/** The answer of a server on this port. In what it says of itself, the order and the case of the names may differ. */
function answerOf(port, { method = 'GET', url, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c)).on('error', reject);
      res.on('end', () => {
        const names = res.rawHeaders.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase());
        const lines = names.map((name, i) => `${name}: ${res.rawHeaders[i * 2 + 1]}`).filter((line) => !line.startsWith('date:'));
        resolve([res.statusCode, res.statusMessage, lines.sort(), Buffer.concat(chunks).toString('latin1')]);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const lineOf = (text, part) => text.split('\n').findIndex((line) => line.includes(part)) + 1;
const places = (e) => (e?.stack ?? []).map((l) => (l.line ? `${l.file}:${l.line}` : l.file));

const SERVER = path.join(FIXTURES, 'web-server.mjs');
const SERVER_TEXT = fs.readFileSync(SERVER, 'utf8');

const REQUESTS = [
  ...['text', 'json', 'empty', 'no-body', 'bytes', 'blob', 'form', 'redirect', 'teapot', 'cookies', 'stream', 'async', 'file'],
  ...['pass', 'pass-cookies', 'pass-status', 'pass-empty', 'pass-gzip', 'pass-slow', 'pass-body', 'pass-init', 'pass-copy'],
  ...['pass-changed', 'pass-rewritten', 'stored', 'piped', 'later', 'rejects', 'throws', 'unknown', 'routes/always', 'routes/methods'],
].map((name) => ({ url: `/${name}` }));
REQUESTS.push(
  { url: '/text', method: 'HEAD' },
  { url: '/pass', method: 'HEAD' },
  { url: '/file', headers: { range: 'bytes=0-3' } },
  { url: '/routes/users/7', headers: { cookie: 'session=s1' } },
  { url: '/routes/methods', method: 'POST', body: 'a body' },
  { url: '/read?q=1', method: 'POST', headers: { 'x-id': '6' }, body: 'read me' },
  { url: '/forward', method: 'POST', headers: { 'content-type': 'text/x-own' }, body: 'a body' },
  { url: '/forward-parts', method: 'POST', headers: { 'content-type': 'text/x-own' }, body: 'its parts' },
  { url: '/forward-stream', method: 'POST', body: 'a stream' },
  { url: '/forward-stream', method: 'POST', body: 'a big one '.repeat(30_000) },
  { url: '/forward-later', method: 'POST', body: 'a stream, later' }
);

for (const [name, { command, flawedBefore, mapsSince }] of Object.entries(RUNTIMES)) {
  const version = versionOf(name);

  describe(`an app on ${name}${version ? ` ${version}` : ''}`, { skip: !version && `${name} isn't installed` }, () => {
    let origin;
    before(async () => {
      origin = await startOddOrigin();
    });
    after(() => origin?.close());

    it('sees what it sees without netbridge', { timeout: 60_000 }, async () => {
      // An origin of its own: what one saw is part of the outcome.
      const other = await startOddOrigin();
      try {
        const env = { SKIP: isOlder(version, flawedBefore[0]) ? flawedBefore[1].join('|') : '' };
        const fixture = [...command, path.join(FIXTURES, 'transparent.mjs')];
        const alone = start(fixture, { ...env, TARGET_ORIGIN: other.url });
        const under = await callsOf(fixture, { env: { ...env, TARGET_ORIGIN: origin.url } }, 30);
        await alone.ended;
        const seenIn = (output) => JSON.parse(/^\[transparent\] (.*)$/m.exec(output)?.[1] ?? 'null');
        assert.ok(seenIn(alone.output), alone.output);
        assert.deepEqual(seenIn(under.output), seenIn(alone.output), under.output);
        assert.equal(under.calls.reused.reqBody, 'as it was');
        const bodies = ['upload', 'of-pieces', 'of-text', 'of-response', 'in-request', 'and-options'].map((call) => under.calls[call].reqBody);
        assert.deepEqual(bodies, ['one,two', 'two pieces', 'a text', 'ten bytes', 'in a Request', 'with options']);
        assert.equal(under.calls.latin1.resBody, 'café');
      } finally {
        other.close();
      }
    });

    describe(`a server on ${name === 'bun' ? 'Bun' : 'Deno'}.serve()`, () => {
      let alone;
      let nb;
      let ports;

      before(async () => {
        alone = start([...command, SERVER], { TARGET_ORIGIN: origin.url });
        nb = await runCli({ command: [...command, SERVER], env: { TARGET_ORIGIN: origin.url } });
        const portIn = (run) => waitFor(() => /\[web-server\] (\d+)/.exec(run.output)?.[1], { timeoutMs: 20_000, label: `the server\n${run.output}` });
        ports = await Promise.all([portIn(alone), portIn(nb)]);
      });
      after(async () => {
        if (alone) end(alone.child);
        await nb?.stop();
      });

      /** The entries of the requests to a path, and the calls made for each. */
      const visitsOf = (list, url) =>
        list
          .filter((e) => e.source === 'inbound' && new URL(e.url).pathname === url)
          .map((visit) => ({ visit, calls: list.filter((e) => e.parentId === visit.id) }));

      it('answers what it answers without netbridge', async () => {
        for (const request of REQUESTS) {
          const [expected, actual] = await Promise.all(ports.map((port) => answerOf(port, request)));
          assert.deepEqual(actual, expected, `${request.method ?? 'GET'} ${request.url}`);
        }
      });

      it('has each call under the request it was made for', async () => {
        const numbers = ['1', '2', '3', '4', '5', '6'];
        await Promise.all(numbers.map((n) => answerOf(ports[1], { url: `/async?n=${n}` })));
        const numberOf = (e) => new URL(e.url).searchParams.get('n');
        const ofNumbers = (list) => visitsOf(list, '/async').filter(({ visit }) => numberOf(visit));
        const list = await nb.waitForRequests((l) => {
          const visits = ofNumbers(l);
          return visits.length === numbers.length && visits.every(({ visit, calls }) => settled(visit) && calls.length === 1 && settled(calls[0]));
        }, 'a call for each request');
        for (const { visit, calls } of ofNumbers(list)) {
          assert.equal(numberOf(calls[0]), numberOf(visit));
          assert.deepEqual([visit.status, visit.resHeaders['x-c']], [200, '3']);
          assert.equal(calls[0].resBody, '{"from":"origin"}');
          assert.match(places(calls[0])[0], new RegExp(`fixtures/web-server\\.mjs:${lineOf(SERVER_TEXT, '/json${new URL(')}$`));
        }
      });

      it('has a request that was passed on, one that failed, and one of a route', async () => {
        const list = await nb.waitForRequests((l) => l.every(settled), 'everything settled');
        const sentOn = (url) => visitsOf(list, url).map(({ calls }) => [calls[0].method, calls[0].reqBody.slice(0, 20)]);
        assert.deepEqual(sentOn('/forward'), [['POST', 'a body']]);
        assert.deepEqual(sentOn('/forward-parts'), [['POST', 'its parts']]);
        assert.deepEqual(sentOn('/forward-stream').sort(), [['POST', 'a big one a big one '], ['POST', 'a stream']]);
        assert.deepEqual(sentOn('/forward-later'), [['POST', 'a stream, later']]);
        const [{ visit: failed }] = visitsOf(list, '/rejects');
        assert.deepEqual([failed.state, failed.error], ['error', 'rejected']);
        if (name === 'bun') assert.equal(new URL(visitsOf(list, '/routes/users/7')[0].calls[0].url).search, '?user=7');
      });
    });

    it('gets an answer from a mock rule', async () => {
      const dir = project({
        'main.mjs': `
          const res = await fetch(process.env.TARGET_ORIGIN + '/json?case=mocked');
          console.log('[app]', res.status, await res.text());
          process.exit();`,
        'rules.json': JSON.stringify([{ url: '/json', response: { status: 203, body: 'from a rule' } }]),
      });
      const options = { args: ['--keep-open', '--mocks', path.join(dir, 'rules.json')], cwd: dir, env: { TARGET_ORIGIN: origin.url } };
      const { calls, output } = await callsOf([...command, 'main.mjs'], options, 1);
      assert.match(output, /^\[app\] 203 from a rule$/m);
      assert.equal(calls.mocked.status, 203);
    });

    // Deno connects to netbridge once the app runs, so the rules are on their way at its first call.
    it('gets one for its first call, however long it took to get to that', async () => {
      const dir = project({
        'main.mjs': `
          const end = Date.now() + 600;
          while (Date.now() < end);
          const res = await fetch(process.env.TARGET_ORIGIN + '/json?case=late');
          console.log('[app]', res.status, await res.text());
          process.exit();`,
        'start.cjs': `
          const [command, ...args] = process.argv.slice(2);
          const timer = setInterval(() => {
            if (!require('fs').existsSync('go')) return;
            clearInterval(timer);
            require('child_process').spawn(command, args, { stdio: 'inherit' });
          }, 20);`,
      });
      const options = { args: ['--keep-open'], cwd: dir, env: { TARGET_ORIGIN: origin.url } };
      const nb = await runCli({ command: [process.execPath, 'start.cjs', ...command, 'main.mjs'], ...options });
      try {
        const rule = JSON.stringify({ url: '/json', response: { status: 203, body: 'from a rule' } });
        await fetch(`${nb.base}/api/mocks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: rule });
        fs.writeFileSync(path.join(dir, 'go'), '');
        const list = await nb.waitForRequests((l) => l.length > 0 && l.every(settled), `the mocked call\n${nb.output}`);
        assert.deepEqual(list.map((e) => e.status), [203]);
        assert.match(nb.output, /^\[app\] 203 from a rule$/m);
      } finally {
        await nb.stop();
      }
    });

    it('ends once it has nothing left to do', async () => {
      const dir = project({ 'main.mjs': "console.log('[app]', await (await fetch(process.env.TARGET_ORIGIN + '/plain?case=only')).text());" });
      const { calls, output } = await callsOf([...command, 'main.mjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 1);
      assert.match(output, /^\[app\] plain text$/m);
      assert.equal(calls.only.resBody, 'plain text');
    });

    const endings = { 'an error': "throw new Error('the end')", 'process.exit()': 'process.exit(1)' };
    if (name === 'deno') endings['Deno.exit()'] = 'Deno.exit(1)';
    for (const [what, code] of Object.entries(endings)) {
      it(`keeps the last calls of a process that ends by ${what}`, async () => {
        const dir = project({
          'main.mjs': `
            const at = process.env.TARGET_ORIGIN;
            fetch(at + '/hang?case=open').catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 100));
            await (await fetch(at + '/plain?case=last')).text();
            ${code};`,
        });
        const { calls } = await callsOf([...command, 'main.mjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 2);
        assert.deepEqual([calls.last.state, calls.last.resBody], ['done', 'plain text']);
        assert.equal(calls.open.state, 'error');
      });
    }

    const skip = version && isOlder(version, mapsSince) && `needs ${name} ${mapsSince}`;
    it('has the lines of the sources of compiled code', { skip }, async () => {
      const SOURCE = `interface Stock {
  name: string;
}

export async function load(name: string): Promise<Stock> {
  const res = await fetch(\`\${process.env.TARGET_ORIGIN}/json?case=\${name}\`);
  return { name: await res.text() };
}
`;
      const compile = (lines) => {
        const { outputText, sourceMapText } = ts.transpileModule('\n'.repeat(lines) + SOURCE, {
          fileName: 'stock.ts',
          compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022, sourceMap: true },
        });
        const map = { ...JSON.parse(sourceMapText), sources: ['../lib/stock.ts'] };
        // Turbopack writes maps like this one, with a part for each module.
        const sections = { version: 3, sections: [{ offset: { line: 1, column: 0 }, map }] };
        const code = outputText.replace(/\/\/# sourceMappingURL=.*/, '');
        return `// made by a build\n${code}//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(sections)).toString('base64')}\n`;
      };
      const main = `
        import fs from 'node:fs';
        const version = (n) => import('./out/stock.mjs?t=' + n);
        await (await version(1)).load('compiled');
        fs.writeFileSync('out/stock.mjs', fs.readFileSync('out/edited.mjs'));
        await (await version(2)).load('edited');
        process.exit();`;
      const dir = project({ 'main.mjs': main, 'out/stock.mjs': compile(0), 'out/edited.mjs': compile(3), 'lib/stock.ts': SOURCE });
      const { calls } = await callsOf([...command, 'main.mjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 2);
      const line = lineOf(SOURCE, 'fetch(');
      assert.deepEqual([places(calls.compiled)[0], places(calls.edited)[0]], [`lib/stock.ts:${line}`, `lib/stock.ts:${line + 3}`]);
    });

    it('has the line that evaluates code, for a call of that code', async () => {
      const main = `
        const run = new Function('url', '\\n\\n\\nreturn fetch(url).then((res) => res.text())');
        const text = await run(process.env.TARGET_ORIGIN + '/plain?case=nameless');
        process.exit(text ? 0 : 1);`;
      const dir = project({ 'main.mjs': main });
      const { calls } = await callsOf([...command, 'main.mjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 1);
      assert.equal(places(calls.nameless)[0], `main.mjs:${lineOf(main, 'await run(')}`);
    });

    it('has the file of code that Vite runs, without a wrong line', async () => {
      const evaluated = '"use strict";\nawait (await fetch(url)).text();\n//# sourceURL=';
      const dir = project({
        'node_modules/vite/package.json': '{"name":"vite","type":"module","main":"dist/node/index.js"}',
        'node_modules/vite/dist/node/index.js': `
          const AsyncFunction = (async () => {}).constructor;
          export const run = (code, url) => new AsyncFunction('url', code)(url);`,
        'src/page.ts': 'interface Page {\n  title: string;\n}\n',
        'main.mjs': `
          import { run } from 'vite';
          import path from 'node:path';
          await run(${JSON.stringify(evaluated)} + path.resolve('src/page.ts'), process.env.TARGET_ORIGIN + '/plain?case=page');
          process.exit();`,
        'package.json': '{"type":"module"}',
      });
      const { calls } = await callsOf([...command, 'main.mjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 1);
      assert.equal(places(calls.page)[0], 'src/page.ts');
    });

    if (name === 'bun') {
      // In a project without a node_modules folder, Bun downloads each package it is asked for.
      it('gets no package it did not ask for', async () => {
        const asked = [];
        const registry = http.createServer((req, res) => {
          asked.push(req.url);
          res.writeHead(404).end('{}');
        });
        await new Promise((resolve) => registry.listen(0, '127.0.0.1', resolve));
        try {
          const dir = project({ 'main.mjs': "await fetch(process.env.TARGET_ORIGIN + '/plain?case=one'); process.exit();" });
          const env = {
            TARGET_ORIGIN: origin.url,
            BUN_CONFIG_REGISTRY: `http://127.0.0.1:${registry.address().port}/`,
            BUN_INSTALL_CACHE_DIR: path.join(dir, 'cache'),
          };
          await callsOf(['bun', 'main.mjs'], { cwd: dir, env }, 1);
          assert.deepEqual(asked, []);
        } finally {
          registry.close();
        }
      });

      it('can have workers, which see what they see without netbridge', async () => {
        const dir = project({
          'own.cjs': 'globalThis.loaded = (globalThis.loaded ?? 0) + 1;',
          'look.mjs': `
            console.log('[app] look', process.env.CHANGED, process.env.A, process.argv.slice(2).join());
            // Windows finds a variable by its name in any case, but not in a worker with options.
            if (!process.env.CHANGED) {
              const before = [typeof process.env.PATH, typeof process.env.path, 'path' in process.env];
              process.env.path = 'new';
              console.log('[app] PATH', ...before, process.env.PATH === 'new', Object.keys(process.env).filter((name) => /^path$/i.test(name)).length);
            }`,
          'job.mjs': `
            const [name, inner] = process.argv.slice(2);
            await (await fetch(process.env.TARGET_ORIGIN + '/plain?case=' + name)).text();
            console.log('[app]', name, 'loaded', globalThis.loaded ?? 0, Worker.name, Bun.isMainThread);
            if (inner) new Worker(new URL(import.meta.url), { argv: [inner] });`,
          'main.mjs': `
            import threads, { Worker as Thread } from 'node:worker_threads';
            const job = new URL('./job.mjs', import.meta.url);
            const ended = (worker) => new Promise((resolve) => (worker.on ? worker.on('exit', resolve) : worker.addEventListener('close', resolve)));
            class Mine extends Thread {}
            const options = Object.freeze({ argv: ['thread'] });
            process.env.CHANGED = 'after the start';
            await ended(new Worker(job, { argv: ['web', 'inner'] }));
            await ended(new Thread(job, options));
            await ended(new Worker(job, { argv: ['own'], preload: './own.cjs' }));
            const mine = new Mine(job, { argv: ['mine'], preload: ['./own.cjs'] });
            console.log('[app]', mine instanceof Mine, mine instanceof Thread, mine.constructor === Mine, threads.Worker === Thread);
            await ended(mine);
            for (const Any of [Worker, Thread]) {
              console.log('[app]', Any.name, Any.length, Any.prototype.constructor === Any, Object.keys(Any.prototype).includes('constructor'));
              // One without options gets other variables than one with some, and options may come from anywhere.
              class Options {
                #argv = ['getter'];
                get argv() { return this.#argv; }
              }
              for (const args of [[], [undefined], [{}], [{ env: { A: '1' } }], [new Options()], [Object.create({ argv: ['inherited'] })]]) {
                await ended(new Any(new URL('./look.mjs', import.meta.url), ...args));
              }
              for (const args of [[], [undefined], [5]]) {
                try {
                  new Any(...args);
                } catch (err) {
                  console.log('[app]', err.name, err.message);
                }
              }
            }`,
        });
        // The one in a worker may be done before or after the next one.
        const said = (output) => (output.match(/^\[app\] .*$/gm) ?? []).sort();
        const both = async () => {
          const alone = start(['bun', 'main.mjs'], { TARGET_ORIGIN: origin.url }, dir);
          try {
            let ended = false;
            alone.ended.then(() => (ended = true));
            const under = await callsOf(['bun', 'main.mjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 5);
            await waitFor(() => ended, { timeoutMs: 20_000, label: `the end of the one without netbridge\n${alone.output}` });
            if (said(alone.output).length < 30) throw new Error(`waiting for the end of the one without netbridge, which has come too early\n${alone.output}`);
            return { alone, under };
          } finally {
            alone.child.kill('SIGKILL');
          }
        };
        // Bun 1.3 can come to a halt when a worker ends that has started another one, and 1.2 to an end, without netbridge as well.
        const { alone, under } = await both().catch((err) => {
          if (!isOlder(version, '1.4.0') || !err.message.includes('waiting for the end of')) throw err;
          return both();
        });
        assert.deepEqual(said(under.output), said(alone.output));
        assert.equal(said(under.output).length, 30, under.output);
        const names = ['inner', 'mine', 'own', 'thread', 'web'];
        assert.deepEqual(Object.keys(under.calls).sort(), names);
        assert.deepEqual(names.map((call) => places(under.calls[call])[0]), names.map(() => 'job.mjs:3'));
      });

      it('is captured in a script that gives NODE_OPTIONS a value of its own', { skip: process.platform === 'win32' }, async () => {
        // Only these of its variables may have a folder of netbridge's in them.
        const app = `
          const odd = Object.keys(process.env).filter((name) => process.env[name].includes(${JSON.stringify(path.join(ROOT, 'dist'))}));
          console.log('[app]', process.argv[2], require('http').maxHeaderSize, odd.sort().join());
          fetch(process.env.TARGET_ORIGIN + '/plain?case=' + process.argv[2]).then((res) => res.text());`;
        const own = 'NODE_OPTIONS=--max-http-header-size=20000';
        const scripts = { dev: `${own} node app.cjs node && ${own} bun app.cjs bun` };
        const dir = project({ 'app.cjs': app, 'package.json': JSON.stringify({ private: true, scripts }) });
        const { calls, output } = await callsOf(['bun', 'run', 'dev'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 2);
        assert.deepEqual(Object.keys(calls).sort(), ['bun', 'node'], output);
        assert.match(output, /^\[app\] node 20000 BUN_INSPECT_PRELOAD,(DOTNET_STARTUP_HOOKS,)?(JAVA_TOOL_OPTIONS,)?(NETBRIDGE_PHP_APPEND,)?(NETBRIDGE_PHP_PREPEND,)?NODE_OPTIONS,(PATH,)?(PHP_INI_SCAN_DIR,)?PYTHONPATH,RUBYOPT(,RUSTC_WRAPPER)?$/m);
        assert.match(output, /^\[app\] bun \d+ BUN_INSPECT_PRELOAD,(DOTNET_STARTUP_HOOKS,)?(JAVA_TOOL_OPTIONS,)?(NETBRIDGE_PHP_APPEND,)?(NETBRIDGE_PHP_PREPEND,)?(PATH,)?(PHP_INI_SCAN_DIR,)?PYTHONPATH,RUBYOPT(,RUSTC_WRAPPER)?$/m);
      });

      // Which knows the PATH and NODE_OPTIONS, but not the variable for Bun.
      it('is captured where Turborepo starts it', async () => {
        const app = {
          'main.mjs': "await (await fetch(process.env.TARGET_ORIGIN + '/plain?case=' + process.argv[2])).text();",
          'node_modules/turbo/bin/turbo': `
            const known = ['NODE_OPTIONS', 'PATH', 'Path', 'SystemRoot', 'TARGET_ORIGIN'];
            const env = Object.fromEntries(known.filter((name) => name in process.env).map((name) => [name, process.env[name]]));
            const [command, ...args] = process.argv.slice(2);
            require('child_process').spawn(command, args, { env, stdio: 'inherit' });`,
        };
        const calls = async (files, count, ...task) => {
          const dir = project({ ...app, ...files });
          const turbo = path.join(dir, 'node_modules', 'turbo', 'bin', 'turbo');
          return Object.keys((await callsOf([process.execPath, turbo, ...task], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, count)).calls).sort();
        };
        const npm = "require('child_process').spawn('bun', ['main.mjs', 'npm'], { stdio: 'inherit' });";
        assert.deepEqual(await calls({ 'npm.cjs': npm }, 1, process.execPath, 'npm.cjs'), ['npm']);
        // Bun as the package manager. On Windows that takes a setting of Turborepo's.
        if (process.platform === 'win32') return;
        const scripts = { dev: 'bun main.mjs bun && NODE_OPTIONS=--no-warnings bun main.mjs own' };
        assert.deepEqual(await calls({ 'package.json': JSON.stringify({ private: true, scripts }), 'bun.lock': '' }, 2, 'bun', 'run', 'dev'), ['bun', 'own']);
      });

      it('can be a server that is the default export, with a list of routes of its own', async () => {
        const dir = project({
          'app.mjs': `
            class App {
              port = 0;
              routes = [{ method: 'GET', path: '/', handler() {} }]; // as in Hono, and not what Bun means by the name
              fetch = async () => new Response('passed on: ' + (await (await fetch(process.env.TARGET_ORIGIN + '/plain')).text()));
            }
            export default new App();`,
        });
        const nb = await runCli({ command: ['bun', 'app.mjs'], cwd: dir, env: { TARGET_ORIGIN: origin.url } });
        try {
          const health = async () => (await fetch(`${nb.base}/api/health`)).json();
          const port = await waitFor(async () => (await health()).ports?.[0], { label: `the port of the app\n${nb.output}` });
          assert.equal((await answerOf(port, { url: '/' }))[3], 'passed on: plain text');
          const list = await nb.waitForRequests((l) => l.length === 2 && l.every(settled), 'the request and its call');
          assert.equal(list.find((e) => e.source === 'fetch').parentId, list.find((e) => e.source === 'inbound').id);
        } finally {
          await nb.stop();
        }
      });

      it('loads a preload of its own too, also under two of netbridge', async () => {
        const dir = project({
          'of the app/preload.cjs': 'globalThis.loaded = (globalThis.loaded ?? 0) + 1;',
          'main.mjs': "console.log('[app] loaded', globalThis.loaded); await fetch(process.env.TARGET_ORIGIN + '/plain?case=one'); process.exit();",
        });
        const options = { cwd: dir, env: { TARGET_ORIGIN: origin.url, BUN_INSPECT_PRELOAD: path.join(dir, 'of the app/preload.cjs') } };
        const { calls, output } = await callsOf(['bun', 'main.mjs'], options, 1);
        assert.match(output, /^\[app\] loaded 1$/m);
        assert.equal(calls.one.status, 200);
        const nested = await runCli({ command: [process.execPath, CLI, '--port', '0', '--', 'bun', 'main.mjs'], ...options });
        await nested.exited;
        assert.match(nested.output, /^\[app\] loaded 1$/m);
      });
    }

    if (name === 'deno') {
      const main = () => `
        const res = await fetch('${origin.url}/plain?case=one');
        console.log('[app]', await res.text());`;

      it('needs no permission but the one for the network', async () => {
        const dir = project({ 'main.mjs': main() });
        const { calls, output } = await callsOf(['deno', 'run', '--no-prompt', '--allow-net', 'main.mjs'], { cwd: dir }, 1);
        assert.match(output, /^\[app\] plain text$/m);
        assert.equal(calls.one.resBody, 'plain text');
        assert.deepEqual(places(calls.one), ['main.mjs:2']);
      });

      it('runs without that one, and says what to add', async () => {
        const dir = project({ 'main.mjs': "console.log('[app] ran');" });
        const { calls, output } = await callsOf(['deno', 'run', '--no-prompt', 'main.mjs'], { cwd: dir }, 0);
        assert.match(output, /^\[app\] ran$/m);
        assert.match(output, /add --allow-net=127\.0\.0\.1:\d+$/m);
        assert.deepEqual(calls, {});
      });

      // Next.js reads NODE_OPTIONS, writes them anew for the server it starts, and puts a `=` where Deno wants a space.
      it('may be kept from the PATH, and from most programs', async () => {
        const dir = project({
          'main.mjs': `
            await (await fetch('${origin.url}/plain?case=' + Deno.args[0])).text();
            if (Deno.args[0] === 'node') {
              const { stdout } = await new Deno.Command('node', { args: ['-p', '6 * 7'] }).output();
              console.log('[app]', new TextDecoder().decode(stdout));
            }`,
        });
        const allow = ['deno', 'run', '--no-prompt', '--allow-net', '--allow-read', '--allow-env'];
        const { calls } = await callsOf([...allow, '--deny-env=PATH,NODE', 'main.mjs', 'env'], { cwd: dir }, 1);
        assert.equal(calls.env.resBody, 'plain text');
        // Deno looks for this one at the start, and it has to be the same one later on.
        const words = [...allow, '--allow-run=node', 'main.mjs', 'node'];
        fs.writeFileSync(path.join(dir, 'dev.sh'), `#!/bin/sh\n# leaves NODE_OPTIONS alone\n${words.join(' ')}\n`, { mode: 0o755 });
        const { output } = await callsOf(process.platform === 'win32' ? words : ['./dev.sh'], { cwd: dir }, 1);
        assert.match(output, /^\[app\] 42$/m);
      });

      it('can be the dev server of Next.js', async () => {
        const dir = project({
          'node_modules/next/package.json': '{"name":"next","version":"16.5.3"}',
          'node_modules/next/dist/bin/next.cjs': `
            const { parseArgs } = require('node:util');
            const words = process.env.NODE_OPTIONS.match(/"(?:\\\\.|[^"\\\\])*"|\\S+/g).map((word) => (word.startsWith('"') ? JSON.parse(word) : word));
            const { values } = parseArgs({ args: words, strict: false, tokens: true });
            const text = (value) => (value.includes(' ') && !value.startsWith('"') ? JSON.stringify(value) : value);
            const NODE_OPTIONS = Object.entries(values).map(([key, value]) => (value === true ? '--' + key : '--' + key + '=' + text(value))).join(' ');
            require('node:child_process').fork(require.resolve('../server.cjs'), { env: { ...process.env, NODE_OPTIONS } });`,
          'node_modules/next/dist/server.cjs': "fetch(process.env.TARGET_ORIGIN + '/plain?case=started').then((res) => res.text()).then(() => process.exit());",
        });
        const { calls } = await callsOf([...command, 'node_modules/next/dist/bin/next.cjs'], { cwd: dir, env: { TARGET_ORIGIN: origin.url } }, 1);
        assert.equal(calls.started.resBody, 'plain text');
      });
    }
  });
}
