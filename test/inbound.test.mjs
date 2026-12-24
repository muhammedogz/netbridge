/**
 * Inbound requests of servers other than a plain http one, and of apps that
 * do more with a request than answer it: fixtures/servers.mjs, under
 * netbridge with --overlay. (correlation.test.mjs has the usual ones.)
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { despiteCrashes, FIXTURES, runCli, settled, startOrigin, waitFor } from './helpers.mjs';

let origin;
let nb;
let seen;
let list;
before(async () => {
  origin = await startOrigin();
  await despiteCrashes(async () => {
    nb = await runCli({
      args: ['--overlay', '--keep-open'],
      command: [process.execPath, path.join(FIXTURES, 'servers.mjs')],
      env: { TARGET_ORIGIN: origin.url },
    });
    const line = await waitFor(() => /^\[(?:servers|netbridge)\] (\{.*|the command ended.*)$/m.exec(nb.output)?.[1], { timeoutMs: 20_000, label: 'the end of the fixture' });
    if (!line.startsWith('{')) throw await nb.stop().then(() => new Error(nb.output));
    seen = JSON.parse(line);
  });
  list = await nb.waitForRequests((l) => l.every(settled), 'settled requests');
});
after(async () => {
  await nb?.stop();
  await origin?.close();
});

/** The inbound request that made the call tagged with `name`. */
const parentOf = (name) => {
  const call = list.find((r) => r.url.endsWith(`/json?for=${name}`));
  assert.ok(call, `the call of ${name}`);
  const parent = list.find((r) => r.id === call.parentId);
  assert.ok(parent, `the request that made the call of ${name}`);
  return parent;
};
const brief = ({ method, url, state, status }) => [method, url.replace(/:\d+/, ''), state, status];

describe('inbound requests', () => {
  it('over HTTP/2', () => {
    assert.equal(seen.http2, 'over HTTP/2');
    assert.deepEqual(brief(parentOf('h2')), ['GET', 'http://127.0.0.1/h2', 'done', 200]);
  });

  it('over HTTP/2, cancelled by the client', () => {
    const left = parentOf('h2-left');
    assert.deepEqual(brief(left), ['GET', 'http://127.0.0.1/h2-left', 'error', undefined]);
    assert.equal(left.error, 'connection closed before the response finished');
  });

  it('whose client waits for a go-ahead before it sends the body', () => {
    assert.equal(seen.expect, 'went on');
    assert.deepEqual(brief(parentOf('continue')), ['POST', 'http://127.0.0.1/continue', 'done', 200]);
  });

  it('to a proxy, which gets a whole url', () => {
    assert.match(seen.proxy, /"route":"json"/);
    assert.deepEqual(brief(parentOf('proxy')), ['GET', 'http://shop.test/cart', 'done', 200]);
  });

  it('queued behind another one, when the client leaves', () => {
    for (const name of ['first', 'second']) assert.equal(parentOf(name).state, 'error', name);
  });

  it('passed on to a second server are one request, and pages get one script', () => {
    // Scripts in the answer, whether the page is whole, and its declared length.
    assert.deepEqual(seen.passedOn, [
      [1, true, null],
      [1, true, null],
      [1, true, null],
      [0, true, '30'],
    ]);
    assert.equal(list.filter((r) => r.source === 'inbound' && r.url.endsWith('/page-1')).length, 1);
    assert.deepEqual(brief(parentOf('data')), ['GET', 'http://127.0.0.1/data', 'done', 200]);
  });
});
