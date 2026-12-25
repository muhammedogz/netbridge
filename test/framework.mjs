/**
 * What an app on any framework has to go through, for frameworks.test.mjs. It
 * is started by the command that people use while they develop, once without
 * netbridge and once with it.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { inspect } from 'util';
import { runCli, settled, sleep, waitFor } from './helpers.mjs';

/** A port for a server that is started next, out of a range that the system gives to nobody who asks for any port. */
let nextPort = 21_000 + (process.pid % 1000) * 8;
export const freePort = () =>
  new Promise((resolve) => {
    const port = nextPort++;
    const server = net.createServer().on('error', () => resolve(freePort()));
    server.listen(port, () => server.close(() => resolve(port)));
  });

/** Whether somebody takes connections there, over IPv4 or IPv6. */
const isTaken = async (port) => {
  const tries = ['127.0.0.1', '::1'].map(
    (host) =>
      new Promise((resolve) => {
        const socket = net.connect({ port, host });
        socket.on('connect', () => resolve(true)).on('error', () => resolve(false));
        socket.on('connect', () => socket.destroy());
      })
  );
  return (await Promise.all(tries)).includes(true);
};

/** The processes that have this in their environment, which all have that a command started. Only Linux tells. */
function processesOf(mark) {
  if (process.platform !== 'linux') return [];
  const found = [];
  for (const pid of fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      if (!fs.readFileSync(`/proc/${pid}/environ`, 'utf8').includes(mark)) continue;
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      // One that has ended, and that nobody has asked about yet, has none.
      if (command) found.push(`${pid} ${command}`);
    } catch {
      /* it has just ended, or is another user's */
    }
  }
  return found;
}

/**
 * Some dev servers do other things if a coding agent starts them, by what
 * agents set: `astro dev` goes on in the background then.
 */
const NO_AGENT = Object.fromEntries(Object.keys(process.env).filter((name) => /^(CLAUDE|CODEX|CURSOR|GEMINI|OPENCODE|COPILOT|AI_AGENT|AGENT$)/.test(name)).map((name) => [name, undefined]));

/** Headers that are different each time, and those that go with all of a page. */
const EACH_TIME = /^(date|server-timing|x-request-id|x-runtime)$/;
const OF_A_PAGE = /^(date|server-timing|x-request-id|x-runtime|content-length|etag)$/;

/**
 * What the app answers, without what is different each time. Of a page that is
 * what it has in `<pre id="shop">`: around it are scripts with names of their own.
 */
async function answerOf(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  const [, attributes, shown] = /<pre id="shop"([^>]*)>(.*?)<\/pre>/s.exec(text) ?? [];
  const headers = Object.fromEntries([...res.headers].filter(([name]) => !(shown === undefined ? EACH_TIME : OF_A_PAGE).test(name)));
  // What is in a cookie may be random.
  if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].replace(/=[^;]*/, '=');
  const body = shown?.replace(/&quot;|&#34;/g, '"') ?? text;
  // Not every framework lets a page set a header.
  return { status: res.status, headers, body, app: headers['x-app'] ?? /data-app="(\w+)"/.exec(attributes)?.[1] };
}

/** The app is up once it answers well. A dev server can turn a request down that comes while it starts. */
export async function firstAnswer(url, of) {
  let last;
  try {
    await waitFor(
      async () => {
        last = await answerOf(url).catch((err) => err.cause ?? err);
        return last.status === 200 || of.hasEnded ? last : null;
      },
      { timeoutMs: 90_000, intervalMs: 250, label: 'an answer' }
    );
  } catch {
    /* it is told below */
  }
  assert.equal(last.status, 200, `${url} doesn't answer: ${inspect(last)}\n${of.output}`);
  return last;
}

/** The line, from 1, that ends with this comment. */
function lineOf(file, name) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const index = lines.findIndex((line) => new RegExp(`(//|#) ${name}$`).test(line));
  assert.notEqual(index, -1, `no line of ${file} is marked as ${name}`);
  return index + 1;
}

/** Fails if something of it is still there after a while. */
export async function endedAll(port, mark, output) {
  await waitFor(async () => !(await isTaken(port)) && processesOf(mark).length === 0, { timeoutMs: 10_000, label: 'the end of it all' }).catch(
    async () => assert.fail(`left behind: port taken: ${await isTaken(port)}, processes: ${processesOf(mark).join('\n')}\n${output}`)
  );
}

/** Start it without netbridge, and resolve with what `work` does. */
async function alone({ command, cwd, env, endsBy }, port, work) {
  const mark = randomUUID();
  const child = spawn(command[0], command.slice(1), {
    cwd,
    env: { ...process.env, ...env, NB_TEST_MARK: mark },
    stdio: ['ignore', 'pipe', 'pipe'],
    // In a group of its own, which is what a terminal sends a Ctrl+C to.
    detached: true,
  });
  const of = { output: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (of.output += data));
  const exited = new Promise((resolve) => child.on('close', resolve).on('error', (err) => resolve((of.output += err.message)))).then(() => (of.hasEnded = true));
  try {
    return await work(of);
  } finally {
    const send = (signal) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        /* it has ended by itself */
      }
    };
    send(endsBy === 'key' ? 'SIGKILL' : 'SIGINT');
    const timer = setTimeout(send, 15_000, 'SIGKILL');
    await exited;
    clearTimeout(timer);
    await endedAll(port, mark, of.output);
  }
}

/**
 * @param app.command  what starts it, with PORT in place of the port
 * @param app.cwd      its folder, which gets changed
 * @param app.url      the path that makes two calls
 * @param app.file     where it makes them, in lines that end with `// first` and `// second`. It names itself 'shop', in the header x-app or in the page
 * @param app.reloads  whether the command takes in a file that was changed
 * @param app.isLate   whether it looks for changes only some seconds after the app is up, and doesn't say when
 * @param app.sees     what netbridge has of it: 'all' unless there are limits, 'calls' if those stand on their own, or 'nothing'
 * @param app.unseen   the client that netbridge says it can't see
 * @param app.hasLines  whether the calls have lines of the app. Without, they have the library that makes them
 * @param app.compile  a command that has to run after a change, where another program such as an editor does that
 * @param app.isLineOff  whether a call has the line from before the reload, a limit of hot reload in .NET
 * @param app.endsBy   what a Ctrl+C has to be: a signal to netbridge 'alone', or to the 'group' of all its processes, as it is from a terminal.
 *   With 'key' it has to come from a terminal, and nothing is tested here
 */
export async function check(t, origin, { command, cwd, url: route, file, env = {}, reloads = true, isLate = false, sees = 'all', unseen, compile, isLineOff = false, hasLines = true, endsBy = 'alone' }) {
  const port = await freePort();
  const run = { command: command.map((part) => part.replace('PORT', port)), cwd, env: { ...NO_AGENT, ...env, ORIGIN: origin.url, PORT: String(port) }, endsBy };
  // Some listen at ::1 only, if that is what localhost is, and others at 127.0.0.1 only.
  const url = `http://localhost:${port}${route}`;
  const source = path.join(cwd, file);
  const expected = await alone(run, port, (of) => firstAnswer(url, of));
  assert.equal(expected.app, 'shop', expected.body);

  const mark = randomUUID();
  const nb = await runCli({ command: run.command, cwd, env: { ...run.env, NB_TEST_MARK: mark }, detached: endsBy !== 'alone' });
  const seen = new Set();
  /** The inbound request that is new, and what it called. */
  const latest = async () => {
    if (sees === 'calls') {
      const isNew = (e) => !seen.has(e.id) && settled(e);
      const calls = (await nb.waitForRequests((all) => all.filter(isNew).length === 2, `two calls\n${nb.output}`)).filter(isNew);
      for (const { id } of calls) seen.add(id);
      return { calls: calls.sort((a, b) => a.url.localeCompare(b.url)) };
    }
    const list = await nb.waitForRequests((all) => {
      const [entry] = all.filter((e) => e.source === 'inbound' && !seen.has(e.id));
      return entry && settled(entry) && all.filter((e) => e.parentId === entry.id && settled(e)).length === 2;
    }, `an inbound request with two calls\n${nb.output}`);
    const [entry] = list.filter((e) => e.source === 'inbound' && !seen.has(e.id));
    seen.add(entry.id);
    return { list, entry, calls: list.filter((e) => e.parentId === entry.id).sort((a, b) => a.url.localeCompare(b.url)) };
  };
  const linesOf = (calls) => calls.map(({ stack }) => `${stack?.[0]?.file}:${stack?.[0]?.line}`);
  const wantedLines = () => ['first', 'second'].map((name) => `${file}:${lineOf(source, name)}`);
  let lines;
  try {
    await t.test('answers as it does alone', async () => {
      assert.deepEqual(await firstAnswer(url, nb), expected);
    });

    if (sees === 'nothing') {
      await t.test('has nothing in the list', async () => {
        await answerOf(url);
        await sleep(1000);
        assert.deepEqual(await nb.requests(), []);
      });
      await t.test('names the client', async () => assert.deepEqual(await nb.unseen(), unseen ? [unseen] : []));
    } else await t.test(sees === 'calls' ? 'has both calls' : 'has both calls under one request', async () => {
      // While it starts there may have been more than one.
      const start = await nb.waitForRequests((all) => all.some((e) => sees === 'calls' || e.source === 'inbound') && all.every(settled), `a request\n${nb.output}`);
      for (const { id } of start) seen.add(id);
      await answerOf(url);
      const { entry, calls } = await latest();
      if (entry) {
        assert.equal(new URL(entry.url).pathname, route);
        assert.deepEqual([entry.method, entry.status], ['GET', 200]);
      } else assert.deepEqual(calls.map((call) => call.parentId ?? null), [null, null]);
      assert.deepEqual(calls.map((call) => new URL(call.url).search), ['?call=first', '?call=second']);
      assert.deepEqual(calls.map(({ resBody }) => JSON.parse(resBody).route), ['json', 'json']);
      lines = linesOf(calls);
    });

    const isOfLibrary = (line) => /\.jar:undefined$/.test(line);
    if (sees !== 'nothing') await t.test(hasLines ? 'has their lines' : 'has the library that makes them', () => {
      if (hasLines) assert.deepEqual(lines, wantedLines());
      else assert.ok(lines.every(isOfLibrary), lines.join('\n'));
    });

    if (sees !== 'nothing') await t.test('lets a mock rule answer', async () => {
      const headers = { 'content-type': 'application/json' };
      const rule = { id: 'rule', url: 'call=second', response: { status: 200, body: { route: 'mocked' } } };
      await fetch(`${nb.base}/api/mocks`, { method: 'POST', headers, body: JSON.stringify(rule) });
      const { body } = await waitFor(
        async () => {
          const answer = await answerOf(url);
          return answer.body.includes('mocked') ? answer : null;
        },
        { label: 'an answer with what the rule says' }
      );
      assert.match(body, /"route": ?"json"/);
      await fetch(`${nb.base}/api/mocks/rule`, { method: 'DELETE' });
      await waitFor(async () => !(await answerOf(url)).body.includes('mocked'), { label: 'an answer without it' });
    });

    if (reloads) {
      await t.test('stays in the list after a reload', async () => {
        const comment = /\.(py|rb)$/.test(file) ? '#' : '//';
        const lines = fs.readFileSync(source, 'utf8').replace(/(['"])shop\1/, '$1changed$1').split('\n');
        const at = lineOf(source, 'first') - 1;
        const before = wantedLines();
        lines.splice(at, 0, ...['one', 'two'].map((text) => `${/^\s*/.exec(lines[at])[0]}${comment} ${text}`));
        fs.writeFileSync(source, lines.join('\n'));
        if (compile) {
          const { status, stdout, stderr } = spawnSync(compile[0], compile.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
          assert.equal(status, 0, `${stdout}${stderr}`);
        }
        let savedAt = Date.now();
        const isChanged = async () => {
          if (isLate && Date.now() - savedAt > 5000) {
            savedAt = Date.now();
            fs.utimesSync(source, new Date(), new Date());
          }
          return (await answerOf(url)).app === 'changed';
        };
        await waitFor(isChanged, { timeoutMs: 60_000, label: `the changed app\n${nb.output}` });
        await sleep(300);
        if (sees === 'nothing') return assert.deepEqual(await nb.requests(), []);
        for (const { id } of await nb.requests()) seen.add(id);
        await answerOf(url);
        const after = linesOf((await latest()).calls);
        if (hasLines) assert.deepEqual(after, isLineOff ? before : wantedLines());
        else assert.ok(after.every(isOfLibrary), after.join('\n'));
      });
    }

    await t.test('calls nobody else', async () => {
      const others = (await nb.requests()).filter((e) => e.source !== 'inbound' && !e.url.startsWith(origin.url));
      assert.deepEqual(others.map((e) => e.url), []);
    });

    if (endsBy !== 'key') await t.test('ends with Ctrl+C', async () => {
      const { child } = nb;
      if (endsBy === 'group') process.kill(-child.pid, 'SIGINT');
      else child.kill('SIGINT');
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, { timeoutMs: 20_000, label: `the end of netbridge\n${nb.output}` });
      await endedAll(port, mark, nb.output);
    });
  } finally {
    if (endsBy === 'key') process.kill(-nb.child.pid, 'SIGKILL');
    await nb.stop();
  }
}
