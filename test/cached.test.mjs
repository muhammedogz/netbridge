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
      // What an earlier visit sent can still be on its way, so the calls of this one are told by when their request
      // came in, and not by what the list had before.
      const from = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}${url}`, { signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      const isOfPage = (list, e) => list.some((p) => p.id === e.parentId && startedAt(p) >= from);
      const list = await nb.waitForRequests((l) => {
        const calls = l.filter((e) => isOfPage(l, e));
        return calls.length >= count && calls.every(settled);
      }, `${count} calls of ${url}\n${nb.output}`);
      const calls = list.filter((e) => isOfPage(list, e));
      return { status: res.status, body: res.status === 200 && text ? JSON.parse(text) : text, calls, id: calls[0]?.parentId };
    },
  };
}

/** When a request started: `ts` is the time of the latest event of an entry. */
const startedAt = (e) => (settled(e) && e.durationMs != null ? e.ts - e.durationMs : e.ts);
const nameOf = (e) => new URL(e.url).searchParams.get('call');
/** Each call by its name, with where the answer is from. */
const origins = (calls) => calls.map((e) => [nameOf(e), e.source, e.cache, e.cacheReason].filter(Boolean).join(' ')).sort();
const places = (e) => (e.stack ?? []).map((l) => `${l.file}:${l.line}`);

for (const version of ['13.5.11', '14.2.35', '15.5.31']) {
  const major = parseInt(version, 10);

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

    it('are not taken for cached when nothing is kept, whatever the options say', async () => {
      for (const mode of ['dev', 'start']) {
        const draft = await app.visit(`/${mode}/page?draft`, 4);
        assert.deepEqual(origins(draft.calls), ['menu cache shared', 'menu fetch', 'user cache shared', 'user fetch']);
        const never = await app.visit(`/${mode}/never`, 2);
        assert.deepEqual(origins(never.calls), ['never cache shared', 'never fetch']);
        const terse = await app.visit(`/${mode}/terse`, 2);
        assert.deepEqual(origins(terse.calls), ['terse cache shared', 'terse fetch']);
        // Earlier versions read it all before they give it to the app, which leaves no difference.
        if (major < 15) continue;
        const large = await app.visit(`/${mode}/large`, 2);
        assert.deepEqual(origins(large.calls), ['large cache shared', 'large fetch']);
      }
    });

    it('are all there when there are more than two', async () => {
      const kept = Array(3).fill('four-kept cache hit revalidate: 60');
      const sent = [...Array(3).fill('four-sent cache shared'), 'four-sent fetch'];
      assert.deepEqual(origins((await app.visit('/start/four', 8)).calls), [...kept, 'four-kept fetch', ...sent]);
      assert.deepEqual(origins((await app.visit('/start/four', 8)).calls), [kept[0], ...kept, ...sent]);
      // The one that is made again and again isn't forgotten over a thousand others.
      const { calls } = await app.visit('/start/many', 3);
      assert.deepEqual(origins(calls), ['user cache shared', 'user cache shared', 'user fetch']);
    });

    it('can be shared by calls that would not have been kept, and by functions of unstable_cache()', async () => {
      const mixed = [await app.visit('/dev/mixed', 2), await app.visit('/start/mixed', 2)];
      assert.deepEqual(origins(mixed[0].calls), ['mixed cache shared', 'mixed fetch']);
      assert.deepEqual(origins(mixed[1].calls), ['mixed cache hit revalidate: 60', 'mixed fetch']);
      for (const mode of ['dev', 'start']) {
        const { calls } = await app.visit(`/${mode}/functions`, 2);
        assert.deepEqual(origins(calls), ['functions cache shared', 'functions fetch']);
      }
    });

    it('fail together, with one error for all of them', async () => {
      for (const mode of ['dev', 'start']) {
        const { body, calls } = await app.visit(`/${mode}/broken`, 3);
        assert.deepEqual(body, Array(3).fill(['fetch failed', true]));
        assert.deepEqual(origins(calls), ['broken cache shared', 'broken cache shared', 'broken fetch']);
        assert.deepEqual(new Set(calls.map((e) => e.state)), new Set(['error']));
        assert.equal(new Set(calls.map((e) => e.error)).size, 1);
        for (const e of calls) assert.equal(places(e)[0], at("url('broken', 'boom')"));
      }
    });

    if (major < 15) {
      it('are kept in a route handler without being asked to', async () => {
        assert.deepEqual(origins((await app.visit('/dev/plain?route', 2)).calls), ['plain cache hit', 'plain fetch']);
        // The dev server notes why for the first of them. The other one has that too if it was made in the same millisecond.
        const [second, first] = origins((await app.visit('/dev/plain?route', 2)).calls);
        assert.equal(first, 'plain cache hit auto cache');
        assert.match(second, /^plain cache hit( auto cache)?$/);
        assert.deepEqual(origins((await app.visit('/start/plain?route', 2)).calls), ['plain cache hit', 'plain cache hit']);
      });
    }

    it('are told apart by what they send', async () => {
      await app.visit('/dev/graphql', 3);
      // More than once: the dev server notes a time and a url, and some of these are made in the same millisecond.
      for (const mode of ['dev', 'dev', 'dev', 'start']) {
        const { calls } = await app.visit(`/${mode}/graphql`, 3);
        const facts = calls.map((e) => [JSON.parse(e.reqBody).query, e.source, e.cache, e.cacheReason]).sort();
        assert.deepEqual(facts, [
          ['query Me { me }', 'fetch', undefined, undefined],
          ['query Menu { menu }', 'cache', 'hit', 'revalidate: 60'],
          ['query Shops { shops }', 'cache', 'hit', 'revalidate: 30'],
        ]);
      }
      await app.visit('/dev/beside', 3);
      for (const mode of ['dev', 'dev', 'dev', 'start']) {
        const { calls } = await app.visit(`/${mode}/beside`, 3);
        assert.deepEqual(origins(calls), ['beside cache hit revalidate: 60', 'beside cache shared', 'beside fetch']);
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
      const aborted = await app.visit('/start/abort', 2);
      assert.deepEqual(aborted.body, JSON_BODY);
      assert.deepEqual(origins(aborted.calls), ['abort cache hit revalidate: 60', 'abort fetch']);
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
        'user cache shared',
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
    for (const over of ['copied', 'looked', 'defined']) {
      it(`leaves the calls that Next.js answers in the list (${over})`, async () => {
        const app = await serve(version, { env: { OVER: over } });
        try {
          // Nor does it see what is watched there.
          assert.deepEqual((await app.visit('/start/keys')).body, []);
          const { calls } = await app.visit('/dev/page', 4);
          assert.deepEqual(origins(calls), ['menu cache hit revalidate: 60', 'menu fetch', 'user cache shared', 'user fetch']);
        } finally {
          await app.stop();
        }
      });
    }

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

describe('calls that Next.js 13.4.0 answers itself', () => {
  it('are recorded, though it leaves nothing on the answers to tell them by', async () => {
    const app = await serve('13.4.0');
    try {
      await app.visit('/start/page', 4);
      const { calls } = await app.visit('/start/page', 4);
      const hit = 'menu cache hit revalidate: 60';
      assert.deepEqual(origins(calls), [hit, hit, 'user cache shared', 'user fetch']);
    } finally {
      await app.stop();
    }
  });
});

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

  it('are found by the full path of that file, and not by the one of another app', async () => {
    const { cwd } = await (await fetch(`${app.nb.base}/api/config`)).json();
    const found = async (from) => (await mcp.tool('list_requests', { from })).text.match(/^\S+(?=\s+GET )/gm)?.length ?? 0;
    assert.equal(await found(path.join(cwd, 'app.cjs')), 4);
    assert.equal(await found(path.join(cwd, at('// again'))), 1);
    assert.equal(await found(path.join(cwd, '..', 'admin', 'app.cjs')), 0);
  });
});
