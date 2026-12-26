/**
 * Processes that start and end in ways a dev server's do: a crash, an exit
 * right after a call, a kill, worker threads, preloads of their own, and
 * scripts that are over before anyone looks (--keep-open).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { CLI, FIXTURES, ROOT, runAlone, runCli, settled, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

/** For a process that runs without the CLI. */
const NODE_OPTIONS = `--require "${path.join(ROOT, 'dist', 'preload.js').replace(/\\/g, '\\\\')}"`;

let origin;
/** Takes calls and never answers. */
let silent;
let dir;
before(async () => {
  origin = await startOrigin();
  const server = http.createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  silent = { url: `http://127.0.0.1:${server.address().port}`, server };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-life-'));
});
after(async () => {
  await origin?.close();
  silent?.server.closeAllConnections();
  silent?.server.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Run a script to its end; resolves with what netbridge has of it by then. */
async function capture(script, options = {}) {
  const nb = await runCli({
    args: ['--keep-open'],
    command: [process.execPath, '-e', script],
    env: { ORIGIN: origin.url, SILENT: silent.url, ...options.env },
    cwd: options.cwd,
  });
  try {
    await waitFor(() => nb.output.includes('the command ended'), { label: 'the end of the command' });
    const list = await nb.waitForRequests((l) => l.length > 0 && l.every(settled), `settled calls\n${nb.output}`);
    return { list, output: nb.output };
  } finally {
    await nb.stop();
  }
}
const { ORIGIN, SILENT } = { ORIGIN: 'process.env.ORIGIN', SILENT: 'process.env.SILENT' };

describe('last events', () => {
  it('arrive from a process that exits right after its call', async () => {
    const { list } = await capture(`
      fetch(${ORIGIN} + '/json').then((res) => res.text()).then(() => {
        require('http').get(${SILENT} + '/open').on('error', () => {});
        setTimeout(() => process.exit(4), 100);
      });
    `);
    const [json, open] = list;
    assert.equal(JSON.parse(json.resBody).route, 'json');
    assert.equal(open.state, 'error');
    assert.equal(open.error, 'the process ended before a response came');
  });

  it('arrive from a burst of calls that the process ends with', async () => {
    const { list } = await capture(`
      const call = (_, i) => fetch(${ORIGIN} + '/json?n=' + i).then((res) => res.text());
      Promise.all(Array.from({ length: 300 }, call)).then(() => process.exit());
    `);
    assert.equal(list.length, 300);
    assert.deepEqual(list.filter((r) => r.state !== 'done' || JSON.parse(r.resBody).route !== 'json'), []);
  });

  it('arrive from one that crashes', async () => {
    const { list, output } = await capture("require('http').get('http://127.0.0.1:1/down')");
    assert.match(output, /exit code 1/);
    assert.match(list[0].error, /ECONNREFUSED/);
  });

  it('arrive from one that a signal ends right after its calls, as test runners do with their workers', { skip: process.platform === 'win32' }, async () => {
    const { list } = await capture(`
      const call = (n) => fetch(${ORIGIN} + '/json?n=' + n).then((res) => res.text());
      call(1).then(() => call(2)).then(() => setTimeout(() => process.kill(process.pid, 'SIGKILL'), 1));
    `);
    assert.deepEqual(list.map((r) => [r.state, JSON.parse(r.resBody ?? '{}').route]), [['done', 'json'], ['done', 'json']]);
  });

  it('arrive at a collector that has no time for them until the process is gone', async () => {
    let got = '';
    const busy = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (data) => {
        const isKnown = got.includes('/down');
        got += data;
        if (isKnown || !got.includes('/down')) return;
        for (const until = Date.now() + 700; Date.now() < until; );
      });
    });
    await new Promise((r) => busy.listen(0, '127.0.0.1', r));
    const env = { ...process.env, NODE_OPTIONS, NETBRIDGE_PORT: String(busy.address().port), NETBRIDGE_TOKEN: 'x' };
    const app = spawn(process.execPath, ['-e', "require('http').get('http://127.0.0.1:1/down')"], { env, stdio: 'ignore' });
    const code = await new Promise((r) => app.on('exit', r));
    try {
      await waitFor(() => got.includes('ECONNREFUSED'), { timeoutMs: 3000, label: `the error of the call in ${got}` });
      assert.equal(code, 1);
    } finally {
      busy.close();
    }
  });

  it('are made up for by the collector when it is killed', { skip: process.platform === 'win32' }, async () => {
    const { list, output } = await capture(`
      fetch(${ORIGIN} + '/slow').then(() => {
        require('http').get(${SILENT} + '/open').on('error', () => {});
        setTimeout(() => process.kill(process.pid, 'SIGKILL'), 250);
      });
    `);
    assert.match(output, /SIGKILL/);
    const [slow, open] = list;
    // One that had an answer keeps it; the other never got any.
    assert.deepEqual([slow.state, slow.status, slow.cancelled], ['done', 200, true]);
    assert.deepEqual([open.state, open.error], ['error', 'the process ended before a response came']);
  });
});

describe('a netbridge that is slow to answer', () => {
  it('has its mock rules applied to the first call', async () => {
    const collector = await startSlowCollector({ rules: [{ id: 'r', enabled: true, method: '', url: '*', fail: 'by a rule' }], after: 1000 });
    try {
      const script = `fetch(${ORIGIN} + '/json').then((res) => console.log(res.status), (err) => console.log(err.cause.message));`;
      const env = { NODE_OPTIONS, NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x', ORIGIN: origin.url };
      assert.equal(await runAlone([process.execPath, '-e', script], env), 'by a rule\n');
      assert.deepEqual(collector.told.map((event) => event.phase), ['start', 'error']);
    } finally {
      collector.close();
    }
  });
});

describe('a call that hangs', () => {
  it('is listed while it does', async () => {
    const script = `require('http').get(${SILENT} + '/http'); fetch(${SILENT} + '/fetch');`;
    const nb = await runCli({ command: [process.execPath, '-e', script], env: { SILENT: silent.url } });
    try {
      const list = await nb.waitForRequests((l) => l.length === 2);
      assert.deepEqual(list.map((r) => [r.source, r.state]).sort(), [['fetch', 'pending'], ['http', 'pending']]);
    } finally {
      await nb.stop();
    }
  });
});

describe('worker threads', () => {
  it('have entries of their own', async () => {
    const nb = await runCli({ args: ['--keep-open'], command: [process.execPath, path.join(FIXTURES, 'workers.mjs')], env: { TARGET_ORIGIN: origin.url } });
    try {
      const list = await nb.waitForRequests((l) => l.length === 3 && l.every(settled), 'three calls');
      assert.equal(new Set(list.map((r) => r.pid)).size, 1);
      assert.equal(list.filter((r) => /^\d+t\d+-/.test(r.id)).length, 2, 'ids name the thread');
    } finally {
      await nb.stop();
    }
  });
});

describe('the app changes the ground under the capture', () => {
  it('fake timers and a stopped clock', async () => {
    const { list } = await capture(`
      const timer = { ref: () => timer, unref: () => timer, refresh: () => timer };
      globalThis.setTimeout = globalThis.setInterval = () => timer;
      Date.now = () => 0;
      fetch(${ORIGIN} + '/json').then((res) => res.text());
    `);
    assert.equal(list[0].state, 'done');
    assert.ok(list[0].ts > 1e12, `started at ${list[0].ts}`);
  });

  it('a global agent and a proxy for everything', async () => {
    const { list, output } = await capture(`
      const http = require('http');
      let viaAgent = 0;
      class Proxy extends http.Agent {
        createConnection(...args) { viaAgent++; return super.createConnection(...args); }
      }
      http.globalAgent = new Proxy();
      http.get(${ORIGIN} + '/json', { agent: http.globalAgent }, (res) => res.resume().on('end', () => {
        setTimeout(() => { console.log('connections through the proxy: ' + viaAgent); process.exit(); }, 200);
      }));
    `);
    assert.equal(list.length, 1);
    assert.match(output, /through the proxy: 1$/m, "netbridge's own traffic stays out of it");
  });

  it('a call to netbridge itself', async () => {
    const { list } = await capture(`
      fetch('http://localhost:' + process.env.NETBRIDGE_PORT + '/api/health')
        .catch(() => fetch('http://127.0.0.1:' + process.env.NETBRIDGE_PORT + '/api/health'))
        .then(() => fetch(${ORIGIN} + '/json')).then((res) => res.text());
    `);
    assert.deepEqual(list.map((r) => r.url), [`${origin.url}/json`]);
  });

  it('a call to netbridge itself, for the list of all that were made before it', async () => {
    // Events go out together when there are many. But the connection that the app asks by is up already.
    const { output } = await capture(`
      const call = (_, i) => fetch(${ORIGIN} + '/json?n=' + i).then((res) => res.text());
      const ask = () => fetch('http://127.0.0.1:' + process.env.NETBRIDGE_PORT + '/api/requests').then((res) => res.json());
      (async () => {
        const done = [(await ask()).length];
        for (let i = 0; i < 5; i++) {
          await Promise.all(Array.from({ length: 10 }, call));
          done.push((await ask()).filter((r) => r.state === 'done').length);
        }
        console.log('done by then: ' + done);
      })();
    `);
    assert.match(output, /^done by then: 0,10,20,30,40,50$/m);
  });
});

describe('the http module', () => {
  it('is captured however an app gets hold of it, each in a process that has not loaded it before', async () => {
    const call = (get, name) => `${get}(process.env.ORIGIN + '/json?by=${name}', (res) => res.resume());`;
    const ways = {
      'required.cjs': (name) => `const { get } = require('http'); ${call('get', name)}`,
      'later.cjs': (name) => `setTimeout(() => { const http = require('node:http'); ${call('http.get', name)} }, 20);`,
      'below-https.cjs': (name) => `require('https'); ${call("require('http').get", name)}`,
      'asked-for.cjs': (name) => call("(process.getBuiltinModule ?? require)('http').get", name),
      'named.mjs': (name) => `import { get } from 'node:http'; ${call('get', name)}`,
      'default.mjs': (name) => `import http from 'http'; ${call('http.get', name)}`,
      'whole.mjs': (name) => `import * as http from 'node:http'; ${call('http.get', name)}`,
      'awaited.mjs': (name) => `const { get } = await import('node:http'); ${call('get', name)}`,
      'worker.cjs': (name) => `new (require('worker_threads').Worker)(${JSON.stringify(call("require('http').get", name))}, { eval: true });`,
      'forked.cjs': (name) => `if (process.argv[2]) { ${call("require('http').get", name)} } else require('child_process').fork(__filename, ['child']);`,
    };
    const cwd = fs.mkdtempSync(path.join(dir, 'ways-'));
    for (const [name, script] of Object.entries(ways)) fs.writeFileSync(path.join(cwd, name), script(name));
    const { list, output } = await capture(
      `for (const name of ${JSON.stringify(Object.keys(ways))}) require('child_process').spawnSync(process.execPath, [name], { stdio: 'inherit' });`,
      { cwd }
    );
    assert.deepEqual(list.map((r) => new URL(r.url).searchParams.get('by')).sort(), Object.keys(ways).sort(), output);
  });
});

describe("the app's own preloads", () => {
  /** NODE_OPTIONS with a preload of the app's in it. */
  const preload = (name, code) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, code);
    return `--require "${file.replace(/\\/g, '\\\\')}"`;
  };
  /** What the app prints. The netbridge command is a Node process with the same options itself. */
  const app = (output) => output.slice(output.indexOf('UI'));

  it('are loaded once and before its code, and its other options stay', async () => {
    const own = preload('own preload.cjs', "console.log('[own]');");
    const { list, output } = await capture(
      `console.log('[app] ' + process.env.NODE_OPTIONS); fetch(${ORIGIN} + '/json').then((res) => res.text());`,
      { env: { NODE_OPTIONS: `--max-http-header-size=20000 ${own}` } }
    );
    assert.equal(list.length, 1);
    assert.match(
      app(output),
      /^[^[]*\[own\]\n\[app\] --max-http-header-size=20000 --require "[^"]*own preload\.cjs" --require "[^"]*preload\.js"\n/,
      output
    );
  });

  it('may wrap fetch, and get what the app gave it', async () => {
    const wrap = preload(
      'wrap.cjs',
      'const original = globalThis.fetch; globalThis.fetch = function fetch(input, init) { return original(input, init); };'
    );
    const { list, output } = await capture(
      `
      const url = ${ORIGIN} + '/echo?';
      const form = new FormData();
      form.set('field', 'value');
      const stream = new ReadableStream({ start(c) { c.enqueue(Buffer.from('a stream')); c.close(); } });
      const inits = { text: { body: 'text' }, blob: { body: new Blob(['a blob']) }, form: { body: form }, stream: { body: stream, duplex: 'half' } };
      const calls = Object.entries(inits).map(([name, init]) => [url + name, { method: 'POST', ...init }]);
      calls.push([new Request(url + 'request', { method: 'POST', body: 'of a Request' })]);
      (async () => {
        for (const args of calls) console.log('[got] ' + (await (await fetch(...args)).text()));
      })();
    `,
      { env: { NODE_OPTIONS: wrap } }
    );
    const got = [...output.matchAll(/^\[got\] (.*)$/gm)].map((m) => JSON.parse(m[1]).echoed);
    assert.deepEqual([got[0], got[1], got[3], got[4]], ['text', 'a blob', 'a stream', 'of a Request']);
    assert.match(got[2], /name="field"\r\n\r\nvalue\r\n/);
    const sent = list.map((r) => r.reqBody);
    // The boundary of a form is made up anew each time it is written out.
    const plain = (body) => body.replace(/formdata-\w+-\d+/g, 'B');
    assert.deepEqual(sent.map(plain), got.map(plain));
  });

  it('may put a Request in place of the one of Node', async () => {
    const other = preload('request.cjs', 'globalThis.Request = class Request { constructor(url) { this.url = url; } };');
    const { list } = await capture(`fetch(${ORIGIN} + '/echo', { method: 'POST', body: 'sent' }).then((res) => res.text());`, {
      env: { NODE_OPTIONS: other },
    });
    const [r] = list;
    assert.deepEqual([r.status, r.method, r.reqBody, JSON.parse(r.resBody).echoed], [200, 'POST', 'sent', 'sent']);
  });

  it('are loaded in Next.js too, which up to 15 garbles an option that comes twice', async () => {
    const own = preload('for next.cjs', "console.log('[own] ' + process.argv[2]);");
    // Its command, which starts a worker with the options it was started with.
    const root = path.join(dir, 'shop', 'node_modules', 'next');
    const next = path.join(root, 'dist', 'bin', 'next');
    fs.mkdirSync(path.dirname(next), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"next","version":"15.0.0"}');
    fs.writeFileSync(
      next,
      `
      console.log('[options] ' + process.env.NODE_OPTIONS.split('--require').length);
      if (process.argv[2] === 'dev') require('child_process').spawn(process.execPath, [__filename, 'worker'], { stdio: 'inherit' });
      else fetch(${ORIGIN} + '/json').then((res) => res.text());
    `
    );
    const nb = await runCli({ args: ['--keep-open'], command: [process.execPath, next, 'dev'], env: { ORIGIN: origin.url, NODE_OPTIONS: own } });
    try {
      const [r] = await nb.waitForRequests((l) => l.length === 1 && l.every(settled), `the call of the worker\n${nb.output}`);
      assert.equal(r.status, 200);
      const said = app(nb.output).match(/^\[(?:own|options)\].*$/gm);
      assert.deepEqual(said, ['[own] dev', '[options] 2', '[own] worker', '[options] 2'], nb.output);
    } finally {
      await nb.stop();
    }
  });
});

describe('a task runner that hands on only the variables it knows', () => {
  it('leaves the app captured', async () => {
    const child = `fetch(${ORIGIN} + '/json').then((res) => res.text())`;
    const { list } = await capture(`
      const { NODE_OPTIONS, PATH, SystemRoot, ORIGIN } = process.env;
      const env = { NODE_OPTIONS, PATH, SystemRoot, ORIGIN };
      require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { env, stdio: 'inherit' });
    `);
    assert.deepEqual(list.map((r) => [r.url, r.status]), [[`${origin.url}/json`, 200]]);
  });
});

describe('netbridge inside of netbridge', () => {
  it('leaves the app to the inner one, mock rules and all', async () => {
    const mocks = path.join(dir, 'outer-mocks.json');
    fs.writeFileSync(mocks, JSON.stringify([{ url: '/json', response: { body: 'from the outer one' } }]));
    const call = `require('http').get(${ORIGIN} + '/json', (res) => res.on('data', (d) => console.log('[got] ' + d)))`;
    const nb = await runCli({
      args: ['--mocks', mocks],
      command: [process.execPath, CLI, '--port', '0', '--', process.execPath, '-e', call],
      env: { ORIGIN: origin.url },
    });
    await nb.exited;
    assert.match(nb.output, /^\[got\] \{"route":"json"/m, nb.output);
  });
});

describe('--keep-open', () => {
  it('serves the capture after the command ended, until it is stopped', { skip: process.platform === 'win32' }, async () => {
    const nb = await runCli({
      args: ['--keep-open'],
      command: [process.execPath, '-e', `fetch(${ORIGIN} + '/json').then((res) => res.text()).then(() => process.exitCode = 3)`],
      env: { ORIGIN: origin.url },
    });
    await waitFor(() => nb.output.includes('the command ended (exit code 3)'));
    const [entry] = await nb.waitForRequests((l) => l.length === 1 && l.every(settled));
    assert.equal(entry.status, 200);
    nb.child.kill('SIGINT');
    assert.equal((await nb.exited).code, 3);
  });

  it('ends with the command when it is told to while that runs', { skip: process.platform === 'win32' }, async () => {
    const nb = await runCli({
      args: ['--keep-open'],
      command: [process.execPath, path.join(FIXTURES, 'signals.mjs')],
    });
    await waitFor(() => nb.output.includes('[signals] ready'));
    // What a terminal sends when its window is closed; this app doesn't handle it.
    nb.child.kill('SIGHUP');
    assert.equal((await nb.exited).code, 129);
  });
});
