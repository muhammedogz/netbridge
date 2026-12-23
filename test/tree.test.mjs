/**
 * What the UI makes of a list of calls (ui-src/src/tree.ts): the rows, the
 * calls that repeat, and the line of code each call is shown with.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { buildTree, madeAt, placesOfAll, toRows } = loadUi('tree.ts');

/** `lib/user.ts:7` as a line of code, or `lib/user.ts:7 getUser` in a function. */
const at = (place) => {
  const [, file, line, name] = /^(.+):(\d+)(?: (.+))?$/.exec(place);
  return { file, line: Number(line), name };
};
let id = 0;
const call = (path, from, over = {}) => ({
  id: String(++id),
  source: 'fetch',
  method: 'GET',
  url: `https://api.test${path}`,
  parentId: 'page',
  stack: from?.map(at),
  ...over,
});
const page = { id: 'page', source: 'inbound', method: 'GET', url: 'http://localhost:3000/' };
const shown = (calls) => {
  const tree = buildTree([page, ...calls]);
  return calls.map((c) => {
    const line = madeAt(c, tree);
    return line && `${line.file}:${line.line}`;
  });
};

describe('the line a call is shown with', () => {
  it('is its own', () => {
    assert.deepEqual(shown([call('/a', ['lib/a.ts:3', 'app/page.tsx:9']), call('/b', ['lib/b.ts:3', 'app/page.tsx:10'])]), ['lib/a.ts:3', 'lib/b.ts:3']);
  });

  it('is not the one of a helper that several others call', () => {
    const calls = [
      call('/me', ['lib/api.ts:6', 'lib/user.ts:7', 'app/layout.tsx:5']),
      call('/me', ['lib/api.ts:6', 'lib/user.ts:7', 'app/page.tsx:12']),
      call('/flags', ['lib/api.ts:6', 'lib/flags.ts:3', 'app/page.tsx:13']),
      call('/list', ['lib/api.ts:6']),
    ];
    // Of a chain that is all helpers, the last one. There is nothing better.
    assert.deepEqual(shown(calls), ['app/layout.tsx:5', 'app/page.tsx:12', 'lib/flags.ts:3', 'lib/api.ts:6']);
  });

  it('is not the one of a helper that a function calls more than once', () => {
    const calls = [call('/a', ['lib/api.ts:6 getJson', 'app/page.tsx:9 Page']), call('/b', ['lib/api.ts:6 getJson', 'app/page.tsx:10 Page'])];
    assert.deepEqual(shown(calls), ['app/page.tsx:9', 'app/page.tsx:10']);
  });

  it('stays the same when an edit moves the lines around it', () => {
    const after = { parentId: 'after the edit' };
    const calls = [
      call('/me', ['lib/api.ts:6 getJson', 'lib/user.ts:7 getUser', 'app/page.tsx:12 Page']),
      call('/flags', ['lib/api.ts:6 getJson', 'app/page.tsx:13 Page']),
      // Three lines more at the top of the page, then one in the helper.
      call('/me', ['lib/api.ts:6 getJson', 'lib/user.ts:7 getUser', 'app/page.tsx:15 Page'], after),
      call('/me', ['lib/api.ts:7 getJson', 'lib/user.ts:7 getUser', 'app/page.tsx:15 Page'], { parentId: 'the next' }),
    ];
    assert.deepEqual(shown(calls), ['lib/user.ts:7', 'app/page.tsx:13', 'lib/user.ts:7', 'lib/user.ts:7']);
  });

  it('stays the same when a job that runs outside of requests is edited, and started again', () => {
    const job = (line, pid) => call('/me', ['lib/user.ts:7 getUser', `jobs/sync.ts:${line} sync`], { parentId: undefined, pid });
    assert.deepEqual(shown([job(12, 100), job(15, 200)]), ['lib/user.ts:7', 'lib/user.ts:7']);
    assert.deepEqual(shown([job(12, 100), job(15, 100)]), ['jobs/sync.ts:12', 'jobs/sync.ts:15']);
  });

  it('is left out when nothing is known', () => {
    assert.deepEqual(shown([call('/a')]), [undefined]);
  });
});

describe('calls that repeat', () => {
  it('are the ones that went out more than once for the same request', () => {
    const calls = [
      call('/me', ['app/layout.tsx:5']),
      call('/me', ['app/page.tsx:12']),
      call('/me', ['app/nav.tsx:2'], { source: 'cache', cache: 'shared' }),
      call('/menu', ['app/layout.tsx:6']),
      call('/menu', ['app/page.tsx:13'], { source: 'cache', cache: 'hit' }),
      call('/me', ['app/other.tsx:1'], { parentId: 'another' }),
    ];
    const tree = buildTree([page, ...calls]);
    assert.deepEqual(calls.map((c) => tree.repeats.get(c.id)?.length), [2, 2, undefined, undefined, undefined, undefined]);
    assert.deepEqual(placesOfAll(tree.repeats.get(calls[0].id), tree), ['app/layout.tsx:5', 'app/page.tsx:12']);
  });

  it('name a line once, however often it ran', () => {
    const calls = [call('/me', ['app/page.tsx:12']), call('/me', ['app/page.tsx:12']), call('/me')];
    const tree = buildTree([page, ...calls]);
    assert.deepEqual(placesOfAll(tree.repeats.get(calls[0].id), tree), ['app/page.tsx:12']);
  });
});

describe('rows', () => {
  const calls = [call('/a'), call('/b'), call('/c', undefined, { parentId: undefined })];
  const rows = (filtered, grouped = true, collapsed = []) =>
    toRows(filtered, buildTree([page, ...calls]), grouped, new Set(collapsed)).map(({ r, depth }) => [r.id, depth]);
  const [a, b, c] = calls.map((r) => r.id);

  it('have the calls under the request they were made for', () => {
    // The request itself comes last: it is recorded with its first call.
    assert.deepEqual(rows([calls[0], page, calls[1], calls[2]]), [['page', 0], [a, 1], [b, 1], [c, 0]]);
    assert.deepEqual(rows([page, ...calls], true, ['page']), [['page', 0], [c, 0]]);
    assert.deepEqual(rows([page, ...calls], false), [['page', 0], [a, 0], [b, 0], [c, 0]]);
  });

  it('keep a call whose request is filtered out', () => {
    assert.deepEqual(rows([calls[0], calls[2]]), [[a, 0], [c, 0]]);
  });
});
