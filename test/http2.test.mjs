/**
 * Calls over HTTP/2 and gRPC, and the servers for them. Each app runs without
 * netbridge and under it, and has to see the same.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { startGrpcOrigin } from './grpc-origin.mjs';
import { despiteCrashes, FIXTURES, runAlone, runCli, settled, startOrigin, waitFor } from './helpers.mjs';
import { startHttp2Origin } from './http2-origin.mjs';

const { readMessages } = createRequire(import.meta.url)('../dist/grpc.js');

const origins = {};
before(async () => {
  [origins.http, origins.http2, origins.grpc] = await Promise.all([startOrigin(), startHttp2Origin(), startGrpcOrigin()]);
});
after(() => {
  for (const origin of Object.values(origins)) origin.close();
});

/** Run an app twice. What it saw both times is in its last line, and `list` has what netbridge captured. */
const runBoth = (fixture, env) => despiteCrashes(async () => {
  const command = [process.execPath, path.resolve(FIXTURES, fixture)];
  const nb = await runCli({ args: ['--keep-open'], command, env });
  try {
    const ended = waitFor(() => nb.output.includes('the command ended'), { timeoutMs: 60_000, label: 'the end of the app' });
    const [alone] = await Promise.all([runAlone(command, env), ended]);
    const list = await nb.waitForRequests((l) => l.length > 0 && l.every(settled), 'settled calls');
    const seenIn = (output) => JSON.parse(/^\[\w+\] (\{.*)$/m.exec(output)?.[1] ?? 'null');
    assert.ok(seenIn(alone), `without netbridge it printed ${JSON.stringify(alone)}`);
    assert.ok(seenIn(nb.output), 'under netbridge it printed no line of what it saw');
    return { alone: seenIn(alone), seen: seenIn(nb.output), printed: nb.output, list };
  } catch (err) {
    throw new Error(`${err.message}\n${nb.output}`, { cause: err });
  } finally {
    await nb.stop();
  }
});

const lineOf = (e) => e.stack?.[0] && `${e.stack[0].file.split('/').pop()}:${e.stack[0].line}`;

describe('calls over HTTP/2', () => {
  let run;
  const callOf = (name) => {
    const calls = run.list.filter((e) => e.url.endsWith(`?case=${name}`));
    assert.equal(calls.length, 1, name);
    return calls[0];
  };
  const brief = (name) => (({ method, state, status, resBody }) => [method, state, status, resBody])(callOf(name));

  before(async () => {
    run = await runBoth('http2-calls.mjs', { TARGET_ORIGIN: origins.http2.url });
  });

  it('are what they are without netbridge', () => assert.deepEqual(run.seen, run.alone));

  it('have what was sent and what came back', () => {
    assert.ok(run.list.every((e) => e.source === 'http2'));
    assert.deepEqual(brief('get'), ['GET', 'done', 200, '{"from":"origin"}']);
    assert.equal(callOf('get').url, `${origins.http2.url}/json?case=get`);
    assert.match(lineOf(callOf('get')), /^http2-calls\.mjs:\d+$/);
    assert.deepEqual(brief('head'), ['HEAD', 'done', 200, undefined]);
    assert.deepEqual(brief('post'), ['POST', 'done', 201, '["POST","7","one two"]']);
    const { reqHeaders, reqBody } = callOf('post');
    assert.equal(reqBody, 'one two');
    assert.deepEqual(reqHeaders, { 'content-type': 'text/plain', 'x-id': '7', authorization: '«redacted»' });
    assert.deepEqual(brief('gzip'), ['GET', 'done', 200, 'unpacked']);
    assert.deepEqual(brief('empty'), ['GET', 'done', 204, undefined]);
    assert.deepEqual(callOf('trailers').resTrailers, { 'x-sum': '42' });
    for (const name of ['a', 'b', 'c']) assert.equal(callOf(`together-${name}`).reqBody, name.repeat(3));
  });

  it('show how a body arrived, and one that the app never reads', () => {
    assert.deepEqual(brief('drip'), ['GET', 'done', 200, 'drop drop drop drop ']);
    assert.ok(callOf('drip').resChunks.length > 1);
    assert.deepEqual(brief('unread'), ['GET', 'done', 200, '{"from":"origin"}']);
  });

  it('that fail say why', () => {
    assert.deepEqual(brief('half'), ['GET', 'error', 200, 'half']);
    assert.match(callOf('half').error, /INTERNAL_ERROR/);
    assert.deepEqual(brief('torn'), ['GET', 'error', 200, 'torn']);
    for (const name of ['refused', 'gone', 'nobody', 'left', 'open']) assert.deepEqual(brief(name), ['GET', 'error', undefined, undefined], name);
    // Before 1.4 Bun doesn't tell a stream why there is no connection.
    assert.match(callOf('nobody').error, /ECONNREFUSED|before a response came$/);
    assert.match(callOf('left').error, /before a response came$|NGHTTP2_CANCEL/);
    assert.equal(callOf('open').error, 'the process ended before a response came');
  });

  it('that the app itself cuts short are no failures', () => {
    for (const name of ['closed', 'destroyed', 'aborted']) {
      assert.deepEqual(brief(name).slice(0, 3), ['GET', 'done', 200], name);
      assert.equal(callOf(name).cancelled, true, name);
      assert.match(callOf(name).resBody, /^drop /, name);
    }
  });
});

/** The app and its packages in one file, as the bundlers of frameworks make it. */
function bundle(fixture) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'netbridge-bundle-'));
  const outfile = path.join(folder, 'bundle.mjs');
  const banner = `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const __dirname = ${JSON.stringify(folder)};`;
  esbuild.buildSync({ entryPoints: [path.join(FIXTURES, fixture)], outfile, bundle: true, platform: 'node', format: 'esm', banner: { js: banner } });
  fs.copyFileSync(path.join(FIXTURES, 'shop.proto'), path.join(folder, 'shop.proto'));
  return { folder, outfile };
}

for (const bundled of [false, true]) describe(`calls over gRPC${bundled ? ', with the client in a bundle' : ''}`, () => {
  let run;
  const callOf = (name) => {
    const calls = run.list.filter((e) => e.reqHeaders?.['x-case'] === name);
    assert.equal(calls.length, 1, name);
    return calls[0];
  };
  const messagesOf = (name) => (({ reqBody, resBody }) => [reqBody, resBody].map((body) => body && JSON.parse(body)))(callOf(name));
  /** Calls of @grpc/grpc-js, which doesn't work on every version of a runtime. */
  const byClient = (what, check) => it(what, (t) => (run.seen.unary === undefined ? t.skip('@grpc/grpc-js does not work here') : check()));

  before(async () => {
    const { folder, outfile } = bundled ? bundle('grpc-calls.mjs') : {};
    try {
      run = await runBoth(outfile ?? 'grpc-calls.mjs', { TARGET_GRPC: origins.grpc.address });
    } finally {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('are what they are without netbridge, each in the list once', () => {
    assert.deepEqual(run.seen, run.alone);
    const { cached, together = [], ...seen } = run.seen;
    const names = [...Object.keys(seen), ...together.map((id) => `together-${id}`)];
    if (cached) assert.equal(cached.id, 'cached', 'which was never sent');
    assert.deepEqual(run.list.map((e) => [e.source, e.reqHeaders['x-case']]).sort(), names.map((name) => ['grpc', name]).sort());
  });

  byClient('have their messages with the names of the fields', () => {
    const product = { id: '7', name: 'Shoe ü', price: { cents: '9007199254740993', currency: 'EUR' }, tags: ['new', 'red'] };
    assert.deepEqual(messagesOf('unary'), [{ id: '7' }, { ...product, kind: 'SHOE', weight: 0.5, image: 'AP8=', sizes: { m: 3 } }]);
    assert.equal(messagesOf('packed')[1].id, 'a long one '.repeat(20));
    for (const id of ['a', 'b', 'c']) assert.deepEqual(messagesOf(`together-${id}`).map((message) => message.id), [id, id]);
    const { method, url, status, grpc, reqHeaders, resHeaders, resTrailers } = callOf('unary');
    assert.deepEqual([method, url], ['POST', `http://${origins.grpc.address}/shop.v1.Shop/GetProduct`]);
    assert.deepEqual([status, grpc], [200, { code: 0 }]);
    assert.equal(reqHeaders.authorization, '«redacted»');
    assert.deepEqual([resHeaders['x-server'], resTrailers['x-took']], ['one', '3ms']);
    assert.match(lineOf(callOf('unary')), bundled ? /^bundle\.mjs:\d+$/ : /^grpc-calls\.mjs:\d+$/);
  });

  byClient('have a list where there is a stream of messages', () => {
    const idsOf = (messages) => messages.map(({ id }) => id);
    assert.deepEqual(idsOf(messagesOf('list')[1]), ['1', '2', '3']);
    assert.equal(callOf('list').resChunks.length, 3);
    const [products, summary] = messagesOf('add');
    assert.deepEqual([idsOf(products), summary], [['1', '2'], { count: 2 }]);
    assert.deepEqual(messagesOf('chat').map(idsOf), [['a', 'b'], ['a', 'b']]);
  });

  byClient('say how they ended', () => {
    const { state, status, grpc, resTrailers } = callOf('none');
    assert.deepEqual([state, status, grpc], ['done', 200, { code: 5, message: 'no such product: ü' }]);
    assert.equal(resTrailers['x-reason'], 'unknown');
    // The server ends a call at its deadline too, and can be the first to do so.
    const late = callOf('late');
    assert.deepEqual([late.grpc.code, late.state, late.ttfbMs > 0], [4, ...(late.status ? ['done', true] : ['error', false])]);
    const nobody = callOf('nobody');
    assert.deepEqual([nobody.state, nobody.grpc.code], ['error', 14]);
    assert.match(nobody.error, /connect/i);
    const left = callOf('left');
    assert.deepEqual([left.state, left.cancelled, left.grpc.code], ['done', true, 1]);
    assert.equal(messagesOf('left')[1][0].id, '1');
    // It is grpc-js that lets go of this one.
    const unreadable = callOf('unreadable');
    assert.deepEqual([unreadable.state, unreadable.cancelled, unreadable.grpc.code], ['done', undefined, 13]);
    assert.match(unreadable.grpc.message, /no such type/);
    assert.deepEqual([messagesOf('unreadable')[0], messagesOf('unreadable')[1][2]], [{ id: '7' }, 'Shoe ü']);
  });

  it('by other clients have the messages by the numbers of their fields', () => {
    const readable = (name) => {
      const { reqHeaders, reqBody, reqBodyEncoding, resHeaders, resBody, resBodyEncoding } = callOf(name);
      const sides = [
        { headers: reqHeaders, body: reqBody, encoding: reqBodyEncoding },
        { headers: resHeaders, body: resBody, encoding: resBodyEncoding },
      ];
      return sides.map((side) => side.body && JSON.parse(readMessages(side)));
    };
    const [request, answer] = readable('wire');
    assert.deepEqual([request, answer[1], answer[2], answer[3]], [{ 1: '7' }, '7', 'Shoe ü', { 1: '9007199254740993', 2: 'EUR' }]);
    assert.deepEqual(callOf('wire').grpc, { code: 0 });
    assert.deepEqual([callOf('wire-none').state, callOf('wire-none').grpc], ['done', { code: 5, message: 'no such product: ü' }]);
    assert.deepEqual(readable('wire-packed')[0], { 1: 'x'.repeat(100) });
  });
});

describe('servers for HTTP/2 and gRPC', () => {
  let run;
  /** The request whose handler made the call with that name. */
  const requestOf = (name) => {
    const call = run.list.find((e) => e.url.endsWith(`/json?for=${name}`));
    assert.ok(call, `the call of ${name}`);
    const request = run.list.find((e) => e.id === call.parentId);
    assert.ok(request, `the request of ${name}`);
    return request;
  };
  const brief = (name) => (({ method, url, state, status }) => [method, new URL(url).pathname, state, status])(requestOf(name));

  before(async () => {
    run = await runBoth('http2-servers.mjs', { TARGET_HTTP: origins.http.url });
  });

  it('answer what they answer without netbridge, and print nothing more', () => {
    assert.deepEqual(run.seen, run.alone);
    assert.doesNotMatch(run.printed, /warning/i);
  });

  it('have each call under the request it was made for', () => {
    const inbound = run.list.filter((e) => e.source === 'inbound');
    assert.ok(inbound.every((e) => e.http2));
    assert.equal(new Set(inbound.map((e) => e.id)).size, inbound.length);
    assert.deepEqual(brief('plain'), ['GET', '/plain', 'done', 201]);
    assert.equal(requestOf('plain').resHeaders['x-by'], 'stream');
    assert.deepEqual(brief('body'), ['POST', '/body', 'done', 200]);
    assert.deepEqual(brief('empty'), ['GET', '/empty', 'done', 204]);
    assert.deepEqual(requestOf('trailers').resTrailers, { 'x-sum': '42' });
    assert.deepEqual(brief('request'), ['GET', '/request', 'done', 202]);
    assert.equal(requestOf('request').resHeaders['x-by'], 'request');
    assert.deepEqual(brief('request-empty'), ['GET', '/request-empty', 'done', 204]);
    assert.deepEqual([brief('both')[3], brief('request-both')[3]], [201, 202]);
  });

  it('show a response that broke off', () => {
    for (const name of ['left', 'reset', 'request-left']) {
      assert.deepEqual(brief(name), ['GET', `/${name}`, 'error', undefined], name);
      // Bun 1.2 doesn't say that a stream without a response is closed.
      assert.match(requestOf(name).error, /^(connection closed|the process ended) before /, name);
    }
  });

  it('have the calls of a gRPC method under its request too', (t) => {
    if (!run.seen.grpc) return t.skip('@grpc/grpc-js does not work here');
    const got = ['POST', '/shop.v1.Shop/GetProduct', 'done', 200];
    for (const id of ['a', 'b', 'none']) assert.deepEqual(brief(`grpc-${id}`), got, id);
    assert.equal(new Set(['a', 'b', 'none', 'left'].map((id) => requestOf(`grpc-${id}`).id)).size, 4);
    assert.deepEqual(requestOf('grpc-a').grpc, { code: 0 });
    assert.deepEqual(requestOf('grpc-none').grpc, { code: 5, message: 'no such product' });
    assert.deepEqual(brief('grpc-list'), ['POST', '/shop.v1.Shop/ListProducts', 'done', 200]);
    assert.deepEqual(brief('grpc-add-2'), ['POST', '/shop.v1.Shop/AddProducts', 'done', 200]);
  });
});
