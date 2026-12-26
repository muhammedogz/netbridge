/**
 * Shared harness for the netbridge integration tests: a local origin server,
 * a CLI runner that reports the collector's real port, and polling helpers.
 * Everything binds to 127.0.0.1 and picks free ports, so test files can run
 * in parallel and no network is needed.
 */
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(__dirname, '..');
export const CLI = path.join(ROOT, 'dist', 'cli.js');
export const FIXTURES = path.join(__dirname, 'fixtures');

// Fail fast with a clear message when the package wasn't built: the CLI and
// the web UI are required dist/ + ui/ artifacts.
if (!fs.existsSync(CLI) || !fs.existsSync(path.join(ROOT, 'ui', 'index.html'))) {
  console.error('netbridge tests: missing build artifacts, run `pnpm build` first.');
  process.exit(1);
}

/** What the apps of the tests run on: Node, or what is named here, such as `bun` or `deno run -A`. */
const RUNTIME = process.env.NETBRIDGE_TEST_RUNTIME?.split(' ') ?? [process.execPath];
export const ON_BUN = RUNTIME[0] === 'bun';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until it returns a truthy value; throws after `timeoutMs`. */
export async function waitFor(fn, { timeoutMs = 10_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      /* retry until the deadline */
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(intervalMs);
  }
}

/**
 * Local origin the fixtures talk to. Routes:
 *   /json   JSON body          /gzip  gzip-encoded JSON
 *   /echo   echoes the body    /boom  drops the socket (network error)
 *   /slow   headers now, body trickles over ~1s
 *   /slow-ish  answers after 50 ms
 *   /big?kb=N  N KiB of text
 *   /moved  a redirect to /json, with a body
 *   /terse  JSON without a status text
 *   /reset  JSON, and then it drops the connection that it seemed to keep
 *   /private  asks for a password, and takes any
 *
 * `keepAliveMs`: how long it keeps a connection without a request. Node closes one after five seconds.
 */
export async function startOrigin({ keepAliveMs } = {}) {
  const server = http.createServer((req, res) => {
    const route = (req.url || '').split('?')[0];
    if (route === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: 'json', ok: true }));
    } else if (route === '/moved') {
      res.writeHead(302, { location: req.url.replace(route, '/json') });
      res.end('it is somewhere else');
    } else if (route === '/method/moved') {
      res.writeHead(302, { location: req.url.replace(route, '/method') }).end();
    } else if (route === '/method') {
      res.end(req.method);
    } else if (route === '/terse') {
      res.writeHead(200, '', { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: 'terse' }));
    } else if (route === '/reset') {
      const { socket } = req;
      res.writeHead(200, { 'content-type': 'application/json' });
      // On Windows the client loses with the connection what it hasn't read yet.
      const isLast = /close/i.test(req.headers.connection);
      res.end(JSON.stringify({ route: 'reset' }), () => isLast || setTimeout(() => socket.resetAndDestroy(), 20));
    } else if (route === '/private') {
      const isKnown = req.headers.authorization !== undefined;
      res.writeHead(isKnown ? 200 : 401, { 'content-type': 'application/json', ...(!isKnown && { 'www-authenticate': 'Basic realm="shop"' }) });
      res.end(JSON.stringify(isKnown ? { route: 'private' } : { who: 'are you' }));
    } else if (route === '/gzip') {
      const payload = zlib.gzipSync(JSON.stringify({ route: 'gzip', compressed: true }));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(payload);
    } else if (route === '/echo') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ echoed: Buffer.concat(chunks).toString('utf8') }));
      });
    } else if (route === '/slow-ish') {
      setTimeout(() => res.end('ok'), 50);
    } else if (route === '/boom') {
      // Not before it has the whole request: the client gets another error if some of that is still on its way.
      req.resume().on('end', () => req.socket.destroy());
    } else if (route === '/big') {
      const kb = Number(new URL(req.url, 'http://x').searchParams.get('kb')) || 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('b'.repeat(kb * 1024));
    } else if (route === '/slow') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.flushHeaders();
      // For one who gives up before it is over there can be more, as a busy machine can stop a process for a while.
      const times = Number(new URL(req.url, 'http://x').searchParams.get('times')) || 10;
      let i = 0;
      const t = setInterval(() => {
        res.write('x');
        if (++i === times) {
          clearInterval(t);
          res.end();
        }
      }, 100);
      res.on('close', () => clearInterval(t));
    } else {
      res.writeHead(404).end();
    }
  });
  const idle = [];
  server.on('connection', (socket) => {
    socket.answered = [];
    // Before the server closes it.
    socket.prependListener('timeout', () => idle.push({ answered: socket.answered, read: socket.bytesRead, written: socket.bytesWritten, system: bothEnds(socket.remotePort) }));
  });
  server.on('request', ({ url, socket }, res) => res.on('finish', () => socket.answered.push(url)));
  if (keepAliveMs) server.keepAliveTimeout = keepAliveMs;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    /** The connections that it closed because nothing came anymore, with what it had answered on them. */
    idle,
    // Node 18 doesn't close those by itself that wait for a request.
    close: () => new Promise((r) => {
      server.close(r);
      server.closeIdleConnections();
    }),
  };
}

/** What Linux says of both ends of a connection, such as how many bytes nobody has read yet. */
function bothEnds(port) {
  if (process.platform !== 'linux') return undefined;
  return spawnSync('ss', ['-tnpi', `sport = :${port} or dport = :${port}`], { encoding: 'utf8', timeout: 3000 }).stdout ?? undefined;
}

/**
 * A collector that is slow. It takes connections, but says nothing until
 * `answer()`, which comes by itself after `after` ms if that is given. `told`
 * has the messages that came in, with whether they came before the answer.
 */
export async function startSlowCollector({ rules = [], after } = {}) {
  const told = [];
  const sockets = new Set();
  let hasAnswered = false;
  const greet = (socket) => socket.write(`HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(rules)}\n`);
  const answer = () => {
    hasAnswered = true;
    for (const socket of sockets) greet(socket);
  };
  const server = net.createServer((socket) => {
    if (hasAnswered) greet(socket);
    else if (after && sockets.size === 0) setTimeout(answer, after);
    sockets.add(socket);
    let rest = '';
    socket.setEncoding('utf8').on('error', () => {});
    socket.on('data', (data) => {
      const lines = (rest + data).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (line.startsWith('{')) told.push({ ...JSON.parse(line), isEarly: !hasAnswered });
        else if (line === '0\r') socket.end(); // that was the last chunk
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    told,
    answer,
    /** Take in no more, or go on with that. */
    pause() {
      for (const socket of sockets) socket.pause();
    },
    resume() {
      for (const socket of sockets) socket.resume();
    },
    /** Take no more connections, as it does before it ends. */
    refuse: () => server.close(),
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

/**
 * End a netbridge that was spawned here, and with it the command it runs.
 * Windows ends a process without a signal it could pass on.
 */
export function end(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
  else child.kill('SIGTERM');
}

/**
 * Run the netbridge CLI. Resolves once the collector printed its UI url.
 * `command` is the argv after `--`; `args` are netbridge options. `detached`
 * puts it in a process group of its own, for signals to all of that.
 */
export async function runCli({ args = [], command, env = {}, cwd, waitForUrl = true, cli = CLI, detached = false } = {}) {
  const argv = [cli, '--port', '0', ...args];
  if (command) argv.push('--', ...onRuntime(command));
  const child = spawn(process.execPath, argv, {
    cwd,
    env: { ...process.env, NETBRIDGE_QUIET: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached,
  });
  let output = '';
  const printed = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) {
    child[name].on('data', (c) => {
      output += c;
      printed[name] += c;
    });
  }
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));

  const handle = {
    child,
    exited,
    get output() {
      return output;
    },
    /** The same by where it was printed: netbridge itself keeps to stderr. */
    printed,
    port: null,
    base: null,
    async stop() {
      end(child);
      await exited;
      // What the command itself started may hold these pipes for longer;
      // don't let that keep the test process alive.
      child.stdout.destroy();
      child.stderr.destroy();
    },
    async requests() {
      const res = await fetch(`${handle.base}/api/requests`);
      return res.json();
    },
    /** The clients that it can't see. */
    async unseen() {
      return (await (await fetch(`${handle.base}/api/health`)).json()).unseen;
    },
    /** Poll /api/requests until `predicate(list)` holds. */
    async waitForRequests(predicate, label = 'captured requests') {
      return waitFor(
        async () => {
          const list = await handle.requests();
          return predicate(list) ? list : null;
        },
        { label, timeoutMs: 15_000, intervalMs: 150 }
      );
    },
  };

  if (waitForUrl) {
    const port = await waitFor(() => output.match(/http:\/\/localhost:(\d+)/)?.[1], {
      label: `netbridge UI url (output so far: ${JSON.stringify(output)})`,
    }).catch(async (err) => {
      await handle.stop();
      throw new Error(`${err.message}\n--- cli output ---\n${output}`);
    });
    handle.port = Number(port);
    handle.base = `http://127.0.0.1:${handle.port}`;
  }
  return handle;
}

/** The command as a test runs it: an app on `process.execPath` is one on the runtime that is tested. */
const onRuntime = (command) => (command[0] === process.execPath ? [...RUNTIME, ...command.slice(1)] : command);

/** Run a command to its end without netbridge. Resolves with all it printed, and with how it ended if not well. */
export function runAlone(command, env = {}) {
  const [file, ...args] = onRuntime(command);
  const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (c) => (output += c));
  return new Promise((resolve) => child.on('close', (code, signal) => resolve(code === 0 ? output : `${output}(${signal ?? `exit code ${code}`})`)));
}

/** A crash of the runtime itself, which netbridge, all JavaScript, is no part of. Windows has a number for it. */
const CRASH = /SIGSEGV|SIGBUS|SIGABRT|SIGTRAP|exit code 3221\d{6}/;

/**
 * Run an app and return what `attempt` does, or start over if the error it
 * throws tells of a crash. Deno 2.9 has them now and then in `node:http2`,
 * on macOS above all, and without netbridge as well.
 */
export async function despiteCrashes(attempt) {
  for (let left = 3; ; left--) {
    try {
      return await attempt();
    } catch (err) {
      const [crash] = CRASH.exec(err.message) ?? [];
      if (!crash || left === 1) throw err;
      console.log(`The runtime crashed (${crash}). Once more.`);
    }
  }
}

/** Start `netbridge mcp` and talk to it. */
export function startMcp(env = {}, cwd = undefined) {
  const child = spawn(process.execPath, [CLI, 'mcp'], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  const received = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    received.push(msg);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  let next = 1;
  return {
    child,
    received,
    request(method, params) {
      const id = next++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return new Promise((resolve) => pending.set(id, resolve));
    },
    async tool(name, args = {}) {
      const msg = await this.request('tools/call', { name, arguments: args });
      return { text: msg.result.content[0].text, isError: msg.result.isError === true };
    },
    stop() {
      child.stdin.end();
      return new Promise((r) => child.on('exit', r));
    },
  };
}

/** Settled = no longer pending. */
export const settled = (r) => r.state === 'done' || r.state === 'error';
