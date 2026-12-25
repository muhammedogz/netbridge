/**
 * What the UI makes of a list of calls (ui-src/src/tree.ts): the rows, the
 * calls that repeat, and the line of code each call is shown with. Also where
 * the list stands when they change (ui-src/src/scroll.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { buildTree, madeAt, placesOfAll, toRows } = loadUi('tree.ts');
const { keptTop } = loadUi('scroll.ts');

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

  it('name the innermost lines at which the ways to them part, helpers included', () => {
    const calls = [
      call('/me', ['lib/api.js:6 getJson', 'app/layout.js:3 Layout', 'app/products/page.js:5 Page']),
      call('/me', ['lib/api.js:6 getJson', 'app/products/page.js:5 Page']),
      call('/cart', ['app/layout.js:3 Layout', 'app/cart/page.js:5 Cart'], { parentId: 'another' }),
    ];
    const tree = buildTree([page, ...calls]);
    assert.equal(madeAt(calls[0], tree).file, 'app/products/page.js');
    assert.deepEqual(placesOfAll(calls.slice(0, 2), tree), ['app/layout.js:3', 'app/products/page.js:5']);
    // One way goes on where the other one starts.
    const inner = call('/me', ['lib/api.js:6 getJson']);
    assert.deepEqual(placesOfAll([calls[1], inner], tree), ['app/products/page.js:5', 'lib/api.js:6']);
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
    toRows([calls[0], page, ...calls.slice(1)], filtered, buildTree([page, ...calls]), grouped, new Set(collapsed)).map(
      ({ r, depth, context, inside }) => [r.id, depth, ...(context ? ['context'] : []), ...(inside ? [`${inside} inside`] : [])]
    );
  const [a, b, c] = calls.map((r) => r.id);

  it('have the calls under the request they were made for', () => {
    // The request itself comes last: it is recorded with its first call.
    assert.deepEqual(rows([calls[0], page, calls[1], calls[2]]), [['page', 0], [a, 1], [b, 1], [c, 0]]);
    assert.deepEqual(rows([page, ...calls], true, ['page']), [['page', 0], [c, 0]]);
    assert.deepEqual(rows([page, ...calls], false), [['page', 0], [a, 0], [b, 0], [c, 0]]);
  });

  it('bring along the request of a call that matches, as context', () => {
    assert.deepEqual(rows([calls[1], calls[2]]), [['page', 0, 'context'], [b, 1], [c, 0]]);
    assert.deepEqual(rows([calls[2]]), [[c, 0]]);
    assert.deepEqual(rows([page]), [['page', 0]]);
    // The flat list has no requests to belong to.
    assert.deepEqual(rows([calls[1]], false), [[b, 0]]);
  });

  it('say how many matches a folded request hides', () => {
    assert.deepEqual(rows([calls[1]], true, ['page']), [['page', 0, 'context', '1 inside']]);
    assert.deepEqual(rows([page, calls[1]], true, ['page']), [['page', 0, '1 inside']]);
    // Nothing of it is filtered out: how many calls it made is all there is to say.
    assert.deepEqual(rows([page, ...calls], true, ['page']), [['page', 0], [c, 0]]);
  });

  it('keep the order of the whole list, whichever call matches', () => {
    const other = { ...page, id: 'other' };
    const [early, between, late] = [call('/early'), call('/x', undefined, { parentId: 'other' }), call('/late')];
    const all = [page, early, other, between, late];
    const shownRows = toRows(all, [between, late], buildTree(all), true, new Set());
    assert.deepEqual(shownRows.map(({ r }) => r.id), ['page', late.id, 'other', between.id]);
  });

  it('keep a call whose request is no longer in the list', () => {
    const orphans = [call('/a', undefined, { parentId: 'gone' }), call('/b', undefined, { parentId: 'gone' })];
    const alone = toRows(orphans, orphans, buildTree(orphans), true, new Set());
    assert.deepEqual(alone, orphans.map((r) => ({ r, depth: 0 })));
  });
});

describe('the list, when its rows change', () => {
  // Scrolled 5 px into b, with c and d below it.
  const view = { ids: ['b', 'c', 'd'], offset: 5 };
  const top = (rows, reading) => {
    const y = keptTop(rows, view, reading, 28);
    return y === undefined ? undefined : (y - view.offset) / 28;
  };

  it('stays where it is when rows are added below', () => {
    assert.equal(top(['a', 'b', 'c', 'd', 'e'], 'c'), 1);
    assert.equal(top(['a', 'b', 'c', 'd', 'e'], null), 1);
  });

  it('moves along with rows that come or go above', () => {
    assert.equal(top(['new', 'a', 'b', 'c', 'd'], 'c'), 2);
    assert.equal(top(['b', 'c', 'd'], 'c'), 0);
  });

  it('keeps the open call in place when one comes in between, and else the first row', () => {
    assert.equal(top(['a', 'b', 'new', 'c', 'd'], 'c'), 2);
    assert.equal(top(['a', 'b', 'new', 'c', 'd'], null), 1);
  });

  it('goes by the next row when the first one is gone, or the open call is out of view', () => {
    assert.equal(top(['a', 'x', 'c', 'd'], null), 1);
    assert.equal(top(['a', 'b', 'c', 'd', 'far'], 'far'), 1);
    assert.equal(top(['a', 'b', 'd'], 'c'), 1);
    assert.equal(top(['x', 'y'], 'c'), undefined);
  });
});
