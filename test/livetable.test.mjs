// The UI's copy of the request table, fed the way the collector's stream does.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadUi } from './ui-module.mjs';

const { LiveTable } = loadUi('liveTable.ts');

const entry = (id, over = {}) => ({
  id,
  state: 'done',
  ts: 1000,
  pid: 1,
  source: 'fetch',
  method: 'GET',
  url: `https://api.test/${id}`,
  status: 200,
  durationMs: 5,
  ...over,
});
const { state: _, ...bare } = entry('x');
const event = (id, phase, over = {}) => ({ ...bare, id, url: `https://api.test/${id}`, phase, ...over });
const seqs = (table) => table.rows().map((r) => `${r.id}:${r.seq}`);

describe('LiveTable', () => {
  it('takes a backlog that comes in several snapshots', () => {
    const t = new LiveTable();
    t.opened();
    t.snapshot([entry('a'), entry('b')]);
    t.snapshot([entry('c')]);
    t.event(event('d', 'start'));
    assert.deepEqual(seqs(t), ['a:1', 'b:2', 'c:3', 'd:4']);
  });

  it('counts the changes to an entry: the list draws a row again when it goes up', () => {
    const t = new LiveTable();
    t.event(event('a', 'start'));
    const [r] = t.rows();
    const first = r.rev;
    t.event(event('a', 'end', { status: 200, durationMs: 5 }));
    assert.equal(t.rows()[0], r);
    assert.ok(r.rev > first);
  });

  it('keeps row numbers over a reconnect to the same netbridge', () => {
    const t = new LiveTable();
    t.opened();
    t.snapshot([entry('a'), entry('b'), entry('c')]);
    t.opened();
    // `a` was evicted and `d` came in while the tab was offline.
    t.snapshot([entry('b')]);
    t.snapshot([entry('c'), entry('d')]);
    assert.deepEqual(seqs(t), ['b:2', 'c:3', 'd:4']);
  });

  it('starts over when another run answers', () => {
    const t = new LiveTable();
    t.opened();
    t.snapshot([entry('a'), entry('b')]);
    t.opened();
    t.snapshot([]);
    assert.deepEqual(t.rows(), []);
    t.event(event('n', 'end'));
    assert.deepEqual(seqs(t), ['n:1']);
  });

  it('a clear empties it, and calls still open then do not come back as half rows', () => {
    const t = new LiveTable();
    t.opened();
    t.snapshot([entry('a'), entry('open', { state: 'pending', status: undefined, durationMs: undefined })]);
    t.clear();
    t.event(event('open', 'end'));
    t.event(event('b', 'end'));
    assert.deepEqual(seqs(t), ['b:1']);
  });

  it('says when the rows are those of another run, or a clear took them', () => {
    const t = new LiveTable();
    t.opened();
    t.snapshot([entry('a')]);
    const first = t.run;
    t.opened();
    t.snapshot([entry('a'), entry('b')]);
    t.event(event('c', 'end'));
    assert.equal(t.run, first);
    t.clear();
    const second = t.run;
    assert.notEqual(second, first);
    t.event(event('d', 'end'));
    t.opened();
    t.snapshot([entry('x')]);
    assert.notEqual(t.run, second);
  });

  it('derives what the rows show from the bodies', () => {
    const t = new LiveTable();
    t.opened();
    const reqBody = '{"query":"query Load { me { id } }"}';
    t.event(event('g', 'start', { method: 'POST', reqBody, status: undefined }));
    assert.deepEqual(t.rows()[0].gql, ['query Load']);
    assert.equal(t.rows()[0].size, undefined);
    t.event(event('g', 'end', { method: 'POST', reqBody, resBody: '{"errors":[{"message":"nö"}]}' }));
    assert.deepEqual(t.rows()[0].gqlErrors, ['nö']);
    assert.equal(t.rows()[0].size, 30, 'bytes, not characters');
    t.event(event('big', 'end', { resBody: 'x', resBodyTruncated: true, resBodySize: 5000 }));
    assert.equal(t.rows()[1].size, 5000);
  });
});
