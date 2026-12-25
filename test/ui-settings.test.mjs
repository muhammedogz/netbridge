/**
 * The settings of the web UI (ui-src/src/settings.ts), and the filters of its
 * top bar: what counts as failed, and the picks of the Filters panel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { DEFAULTS, readSettings, writeSetting, isDefault } = loadUi('settings.ts');
const { isFailed, activePicks, durationBounds, wantsInbound, parseFilter, NO_PICKS } = loadUi('filter.ts');

/** A localStorage with this in it. */
function storage(content = {}) {
  const map = new Map(Object.entries(content));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

const refuse = () => {
  throw new Error('SecurityError');
};
const blocked = { getItem: refuse, setItem: refuse, removeItem: refuse };

test('without anything stored, or a way to store it, the settings are the defaults', () => {
  for (const none of [storage(), blocked, null]) assert.deepEqual(readSettings(none), DEFAULTS);
  assert.deepEqual({ ...DEFAULTS }, {
    theme: 'system',
    grouped: false,
    timeBar: false,
    methodColors: false,
    rowHeight: 28,
    sizeColumn: false,
    mocksButton: 'active',
  });
  assert.ok(isDefault(readSettings(storage())));
});

test('what makes no sense is the default, and the rest still counts', () => {
  const s = readSettings(
    storage({
      'netbridge-theme': 'pink',
      'netbridge-group': 'yes',
      'netbridge-row-height': '1e9',
      'netbridge-mocks-button': '',
      'netbridge-time-bar': '1',
    })
  );
  assert.deepEqual(s, { ...DEFAULTS, timeBar: true });
});

test('who chose a theme, or the grouped or flat list, before there were settings keeps it', () => {
  assert.equal(readSettings(storage({ 'netbridge-group': '1' })).grouped, true);
  assert.equal(readSettings(storage({ 'netbridge-group': '0' })).grouped, false);
  assert.equal(readSettings(storage({ 'netbridge-theme': 'light' })).theme, 'light');
});

test('every setting comes back as it was written', () => {
  const other = {
    theme: 'dark',
    grouped: true,
    timeBar: true,
    methodColors: true,
    rowHeight: 24,
    sizeColumn: true,
    mocksButton: 'always',
  };
  const store = storage();
  for (const [name, value] of Object.entries(other)) {
    writeSetting(store, name, value);
    assert.ok(!isDefault(readSettings(store)), name);
  }
  assert.deepEqual(readSettings(store), other);
  for (const [name, value] of Object.entries(DEFAULTS)) writeSetting(store, name, value);
  assert.deepEqual(readSettings(store), DEFAULTS);
  // The script in index.html knows the system theme by the missing key.
  assert.equal(store.map.has('netbridge-theme'), false);
});

test('writing to a blocked storage does nothing', () => {
  for (const store of [blocked, null]) {
    writeSetting(store, 'theme', 'dark');
    writeSetting(store, 'theme', 'system');
  }
});

const call = (fields) => ({ id: '1', method: 'GET', url: 'http://a.test/', state: 'done', status: 200, ...fields });

test('failed: 4xx, 5xx, no answer, and GraphQL errors behind a 200', () => {
  for (const r of [
    { status: 400 },
    { status: 404 },
    { status: 503 },
    { state: 'error', status: undefined },
    { gqlErrors: ['no such user'] },
  ])
    assert.equal(isFailed(call(r)), true, JSON.stringify(r));
  for (const r of [
    {},
    { status: 204 },
    { status: 304 },
    { status: 101 },
    { state: 'pending', status: undefined },
    { gqlErrors: [] },
  ])
    assert.equal(isFailed(call(r)), false, JSON.stringify(r));
});

test('each pick has a name, and can be taken back on its own', () => {
  assert.deepEqual(activePicks(NO_PICKS), []);
  const picks = {
    methods: new Set(['POST']),
    statuses: new Set(['4xx', '5xx']),
    sources: new Set(['fetch']),
    durMin: '1.5s',
    durMax: 'soon',
  };
  const active = activePicks(picks);
  // `soon` is no duration, so it doesn't filter.
  assert.deepEqual(
    active.map((p) => p.label),
    ['4xx', '5xx', 'POST', 'fetch', '≥ 1500 ms']
  );
  assert.deepEqual([...active[0].without.statuses], ['5xx']);
  assert.equal(active[4].without.durMin, '');
  assert.equal(picks.statuses.size, 2);
});

test('durations that make no sense are flagged and do not filter', () => {
  const bounds = (durMin, durMax) => durationBounds({ ...NO_PICKS, durMin, durMax });
  assert.deepEqual(bounds('500', '1s'), { minMs: 500, maxMs: 1000, minBad: false, maxBad: false });
  assert.deepEqual(bounds('2s', '1s'), { minMs: null, maxMs: null, minBad: true, maxBad: true });
  assert.deepEqual(bounds('x', ' '), { minMs: null, maxMs: null, minBad: true, maxBad: false });
});

test('a query for a kind or the inbound source looks for inbound requests', () => {
  for (const q of ['kind:page', 'foo source:inbound']) assert.equal(wantsInbound(parseFilter(q)), true, q);
  for (const q of ['', 'page', '-kind:page', '-source:inbound', 'source:fetch'])
    assert.equal(wantsInbound(parseFilter(q)), false, q);
});
