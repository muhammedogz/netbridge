/**
 * Calls that Next.js answers without sending them, in a server that does to
 * fetch what its versions do.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FIXTURES, runCli, settled, startMcp, startOrigin, waitFor } from './helpers.mjs';

const APP = fs.readFileSync(path.join(FIXTURES, 'next/app.cjs'), 'utf8');
const at = (text) => `app.cjs:${APP.split('\n').findIndex((l) => l.includes(text)) + 1}`;
const JSON_BODY = { route: 'json', ok: true };

let origin;
const dirs = [];
before(async () => {
  origin = await startOrigin();
});
after(async () => {
  await origin?.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Run the app on a version of Next.js. It is in `apps/web` of a workspace, and started from there. */
async function serve(version, { env, from = 'apps/web', args = ['node_modules/next/dist/server.cjs'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-next-'));
  dirs.push(dir);
  const files = {
    'app.cjs': APP,
    'server.js': "require('next/dist/server.cjs');\n",
    'node_modules/next/package.json': JSON.stringify({ name: 'next', version }),
    'node_modules/next/dist/server.cjs': fs.readFileSync(path.join(FIXTURES, 'next/server.cjs')),
    'node_modules/ts-node/dist/bin.js': "require(require('path').resolve(process.argv[2]));\n",
  };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, 'apps/web', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const command = [process.execPath, ...args];
  const nb = await runCli({ command, cwd: path.join(dir, from), env: { TARGET_ORIGIN: origin.url, ...env } });
  const health = async () => (await fetch(`${nb.base}/api/health`)).json();
  const port = await waitFor(async () => (await health()).ports?.[0], { label: 'the port of the app' });
  return {
    nb,
    stop: () => nb.stop(),
    /** Visit a path. Resolves with the answer, the entry and the `count` calls made for it. */
    async visit(url, count = 0) {
      const known = new Set((await nb.requests()).map((e) => e.id));
      const res = await fetch(`http://127.0.0.1:${port}${url}`, { signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      const isOfPage = (list, e) => list.some((p) => p.id === e.parentId && !known.has(p.id));
      const list = await nb.waitForRequests((l) => {
        const calls = l.filter((e) => isOfPage(l, e));
        return calls.length >= count && calls.every(settled);
      }, `${count} calls of ${url}\n${nb.output}`);
      const calls = list.filter((e) => isOfPage(list, e));
      return { status: res.status, body: res.status === 200 && text ? JSON.parse(text) : text, calls, id: calls[0]?.parentId };
    },
  };
}

const nameOf = (e) => new URL(e.url).searchParams.get('call');
/** Each call by its name, with where the answer is from. */
const origins = (calls) => calls.map((e) => [nameOf(e), e.source, e.cache, e.cacheReason].filter(Boolean).join(' ')).sort();
const places = (e) => (e.stack ?? []).map((l) => `${l.file}:${l.line}`);

for (const version of ['13.5.11', '14.2.35', '15.5.31']) {
  // The React that comes with 13 is loaded once, and shares no more when its fetch is taken off.
  const sharesAfterReload = !version.startsWith('13');

  describe(`calls that Next.js ${version} answers itself`, () => {
    let app;
    let first;
    let second;
    before(async () => {
      app = await serve(version);
      first = await app.visit('/dev/page', 4);
      second = await app.visit('/start/page', 4);
    });
    after(() => app?.stop());

    it('are recorded next to those that went out, with what the app was given', () => {
      for (const { body, calls } of [first, second]) {
        assert.deepEqual(body, [JSON_BODY, JSON_BODY, JSON_BODY, JSON_BODY]);
        assert.deepEqual(calls.map((e) => [e.status, e.resBody]), Array(4).fill([200, JSON.stringify(JSON_BODY)]));
      }
    });

    it('say whether it was the cache, and why, or an equal call of the same render', () => {
      // From the first request on, with the notes of a dev server.
      assert.deepEqual(origins(first.calls), ['menu cache hit revalidate: 60', 'menu fetch', 'user cache shared', 'user fetch']);
      // And without them.
      assert.deepEqual(origins(second.calls), [
        'menu cache hit revalidate: 60',
        'menu cache hit revalidate: 60',
        'user cache shared',
        'user fetch',
      ]);
    });

    it('have their lines, and so do the ones sent after Next.js had a look into its cache', () => {
      for (const { calls } of [first, second]) {
        const [menu, again] = calls.filter((e) => nameOf(e) === 'menu');
        assert.deepEqual(places(menu).slice(0, 2), [at('// menu'), at('// once')]);
        assert.deepEqual(places(again).slice(0, 2), [at('// menu'), at('// again')]);
        for (const e of calls.filter((c) => nameOf(c) === 'user')) assert.equal(places(e)[0], at('// user'));
      }
    });

    it('are not taken for cached when nothing had the answer kept', async () => {
      for (const mode of ['dev', 'start']) {
        const { calls } = await app.visit(`/${mode}/tags`, 2);
        assert.deepEqual(origins(calls), ['tags cache shared', 'tags fetch']);
      }
    });

    it('are told apart by what they send', async () => {
      await app.visit('/dev/graphql', 2);
      for (const mode of ['dev', 'start']) {
        const { calls } = await app.visit(`/${mode}/graphql`, 2);
        const facts = calls.map((e) => [JSON.parse(e.reqBody).query, e.source, e.cache, e.cacheReason]).sort();
        assert.deepEqual(facts, [
          ['query Me { me }', 'fetch', undefined, undefined],
          ['query Menu { menu }', 'cache', 'hit', 'revalidate: 60'],
        ]);
      }
    });

    it('stand next to the call that gets a new answer for a stale one', async () => {
      await app.visit('/dev/stale', 1);
      for (const mode of ['dev', 'start']) {
        const { calls } = await app.visit(`/${mode}/stale`, 2);
        assert.deepEqual(origins(calls), ['stale cache hit revalidate: 1', 'stale fetch']);
        for (const e of calls) assert.equal(places(e)[0], at("url('stale')"));
      }
    });

    it('stay readable after an abort, and their copies have headers of their own', async () => {
      await app.visit('/start/abort');
      assert.deepEqual((await app.visit('/start/abort', 1)).body, JSON_BODY);
      await app.visit('/start/headers');
      const { body, calls } = await app.visit('/start/headers', 1);
      assert.deepEqual(body, [false, '1']);
      assert.deepEqual(origins(calls), ['headers cache hit force-cache']);
    });

    it('are turned down as they are without netbridge', async () => {
      assert.equal((await app.visit('/start/odd')).body, 'turned down: no url');
    });

    it('are recorded after a hot reload as well', async () => {
      await app.visit('/reload');
      const { calls } = await app.visit('/dev/page', 4);
      assert.deepEqual(origins(calls), [
        'menu cache hit revalidate: 60',
        'menu cache hit revalidate: 60',
        sharesAfterReload ? 'user cache shared' : 'user fetch',
        'user fetch',
      ]);
    });

    it('leave fetch to test runners and mock libraries', async () => {
      assert.deepEqual((await app.visit('/start/testRunner', 1)).body, ['from the test', JSON_BODY]);
      assert.equal((await app.visit('/start/startMocks')).status, 200);
      // 13 goes on to put its own fetch over the first one again, which drops the mocks.
      const { status, body } = await app.visit('/start/mocks');
      assert.equal(status, 200, body);
      if (!version.startsWith('13')) assert.deepEqual(body, ['mocked', 'mocked', JSON_BODY, 'fallback', JSON_BODY]);
      assert.equal((await app.visit('/reload')).status, 200);
      assert.deepEqual((await app.visit('/start/page', 4)).body[0], JSON_BODY);
    });
  });

  describe(`a fetch of the app's below the one of Next.js ${version}`, () => {
    it('answers calls that are in no list, and changes others', async () => {
      const app = await serve(version, { env: { MOCKS: 'first' } });
      try {
        await app.visit('/dev/page', 4);
        for (const mode of ['dev', 'start']) {
          const { body, calls } = await app.visit(`/${mode}/mocks`, 3);
          assert.deepEqual(body, ['mocked', 'mocked', JSON_BODY, 'fallback', JSON_BODY]);
          assert.deepEqual(origins(calls), ['down fetch', 'found fetch', 'sent fetch']);
          const page = await app.visit(`/${mode}/page`, 4);
          assert.deepEqual(origins(page.calls).slice(1), ['menu cache hit revalidate: 60', 'user cache shared', 'user fetch']);
        }
      } finally {
        await app.stop();
      }
    });
  });
}

describe("calls that Next.js answers in a server of the app's own", () => {
  const starts = {
    'started by another tool, as in `ts-node server.ts`': { args: ['node_modules/ts-node/dist/bin.js', 'server.js'] },
    'started from the root of the workspace': { from: '.', args: ['apps/web/server.js'] },
  };
  for (const [name, start] of Object.entries(starts)) {
    it(`are recorded when it is ${name}`, async () => {
      const app = await serve('15.5.31', start);
      try {
        const { calls } = await app.visit('/dev/page', 4);
        assert.deepEqual(origins(calls), ['menu cache hit revalidate: 60', 'menu fetch', 'user cache shared', 'user fetch']);
      } finally {
        await app.stop();
      }
    });
  }
});

describe('cached calls for an AI agent', () => {
  let app;
  let mcp;
  let page;
  before(async () => {
    app = await serve('16.5.3');
    page = await app.visit('/dev/page', 4);
    mcp = startMcp({ NETBRIDGE_PORT: String(app.nb.port) });
  });
  after(async () => {
    await mcp?.stop();
    await app?.stop();
  });

  it('are told apart from the ones that went out', async () => {
    const { text: tree } = await mcp.tool('get_call_tree', { id: page.id });
    assert.match(tree, /4 outbound calls, 2 of them answered by Next\.js without a request \(cache\)/);
    assert.doesNotMatch(tree, /DUPLICATE/);
    const hit = page.calls.find((e) => e.cache === 'hit');
    const { text: detail } = await mcp.tool('get_request', { id: hit.id });
    assert.match(detail, /^answered by Next\.js from its cache \(revalidate: 60\): no request went out$/m);
    assert.match(detail, new RegExp(`called from:\\n  ${at('// menu')}:\\d+  menu\\n  ${at('// again')}:\\d+  page`));
    const { text: cached } = await mcp.tool('list_requests', { source: 'cache' });
    assert.equal(cached.match(/\[cache:(hit|shared)/g).length, 2);
  });

  it('are found by the code they were made from', async () => {
    const { text } = await mcp.tool('list_requests', { from: at('// again') });
    const hit = page.calls.find((e) => e.cache === 'hit');
    assert.deepEqual(text.match(/^\S+(?=\s+GET )/gm), [hit.id]);
    assert.match(text, new RegExp(`from ${at('// menu')} < ${at('// again')}$`, 'm'));
  });
});
