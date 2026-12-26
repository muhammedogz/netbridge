/**
 * The app must not notice netbridge. fixtures/transparent.mjs runs twice, on
 * its own and under netbridge, and has to see the same things both times.
 * The entries netbridge made of it are checked as well.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import path from 'path';
import { CLI, FIXTURES, runCli, settled } from './helpers.mjs';
import { JAPANESE, startOddOrigin } from './odd-origin.mjs';

const BODY_LIMIT = 1000;

/** Node's versions differ; whatever this one does, it has to do under netbridge too. */
const VARIES = Symbol('varies');
/** Node 21 itself never closes the connection of a body the app leaves. */
const CLOSES = !process.version.startsWith('v21.');

const EXPECTED = {
  'arguments reused right after the call': { method: 'POST', url: '/echo?case=reused', id: '1', body: 'as it was' },
  'a Request in place of the options': { method: 'POST', url: '/echo?case=forwarded', id: '3', body: 'forwarded' },
  'an upload that streams': [true, 'one,two'],
  'uploads of every kind': [
    ['multipart/form-data; boundary=', true, 4],
    true,
    ['text/x-blob', '6', 'a blob'],
    ['application/x-www-form-urlencoded;charset=UTF-8', '8', 'q=%C3%BC'],
    [null, '5', 'bytes'],
    ['text/x-own', '12', 'of a Request'],
  ],
  'arguments of every kind': VARIES,
  'uploads from a stream': VARIES,
  'an answer before the upload is over': VARIES,
  'a stream sent again after a refused connection': VARIES,
  'the referrer of a Request': VARIES,
  'an abort with a reason of its own': [true, true],
  'a download the app takes its time with': [false, CLOSES, false],
  'a body read into buffers of its own': VARIES,
  'a response without a body': [204, null, ''],
  'leaving a stream early': [true, CLOSES],
  'aborting a stream': ['AbortError', true],
  'aborting one stream after another': Array(10).fill(true),
  'a connection lost in the middle of a body': ['TypeError', 'ECONNRESET'],
  'what a response says about itself': [
    ...Array(2).fill(['/plain?case=target', 200, 'OK', true, true, 'basic', true]),
    true,
    true,
  ],
  'a status outside the standard': [999, false, 'denied'],
  'calls fetch refuses': ['TypeError', 'TypeError'],
  'pieces the app writes over': [10, 'first second'],
  'a small body that unpacks to a lot': true,
  'answers that come packed': VARIES, // Node 21 undoes `gzip, br` in the wrong order
  'a dispatcher that changes the answer': 'PLAIN TEXT',
  'text in other charsets': [4, 9000],
  'a WebSocket handshake': [101, 'ping pong'],
  'a call given up': 'ECONNRESET',
};

let origins;
let nb;
let alone;
let under;
let captured;
const byCase = (name) => captured.filter((r) => r.url.endsWith(`case=${name}`));
const one = (name) => {
  const hits = byCase(name);
  assert.equal(hits.length, 1, `one entry for ${name}, not ${hits.length}`);
  return hits[0];
};
const seenIn = (output) => JSON.parse(/^\[transparent\] (.*)$/m.exec(output)?.[1] ?? 'null');

before(async () => {
  // One each: what an origin saw is part of the outcome.
  origins = await Promise.all([startOddOrigin(), startOddOrigin()]);
  const fixture = path.join(FIXTURES, 'transparent.mjs');
  const child = spawn(process.execPath, [fixture], { env: { ...process.env, TARGET_ORIGIN: origins[0].url } });
  let output = '';
  child.stdout.on('data', (c) => (output += c));
  child.stderr.on('data', (c) => (output += c));
  const ended = new Promise((resolve) => child.on('close', resolve));

  nb = await runCli({
    args: ['--keep-open'],
    command: [process.execPath, fixture],
    env: { TARGET_ORIGIN: origins[1].url, NETBRIDGE_BODY_LIMIT: String(BODY_LIMIT) },
  });
  captured = await nb.waitForRequests((l) => l.every(settled) && l.some((r) => r.url.endsWith('case=given-up')), 'the last case');
  await ended;
  alone = seenIn(output);
  under = seenIn(nb.output);
  assert.ok(alone && under, `both runs finished\n${output}\n${nb.output}`);
}, { timeout: 30_000 });

after(async () => {
  await nb?.stop();
  for (const origin of origins ?? []) origin.close();
});

describe('what the app sees', () => {
  for (const [name, expected] of Object.entries(EXPECTED)) {
    it(name, () => {
      if (expected !== VARIES) assert.deepEqual(alone[name], expected, 'without netbridge');
      assert.deepEqual(under[name], alone[name], 'under netbridge');
    });
  }

  it('has a case for everything the fixture tries', () => {
    assert.deepEqual(Object.keys(under), Object.keys(EXPECTED));
  });
});

describe('what is captured of it', () => {
  it('the request as it went out, not as its arguments look later', () => {
    const r = one('reused');
    assert.equal(r.reqHeaders['x-id'], '1');
    assert.equal(r.reqBody, 'as it was');
    assert.equal(one('forwarded').reqBody, 'forwarded');
    assert.equal(one('upload').reqBody, 'one,two');
    assert.equal(one('one-buffer').reqBody, 'first second');
    assert.match(one('form').reqBody, /name="name"\r\n\r\nŞükrü\r\n[\s\S]*filename="me\.png"[\s\S]*the bytes/);
    assert.deepEqual(['blob', 'params', 'bytes', 'request'].map((name) => one(name).reqBody), ['a blob', 'q=%C3%BC', 'bytes', 'of a Request']);
    const fromStreams = ['of-pieces', 'of-text', 'of-response', 'in-request', 'and-options'].map((name) => one(name).reqBody);
    assert.deepEqual(fromStreams, ['two pieces', 'a text', 'ten bytes', 'in a Request', 'with options']);
  });

  it('arguments of every kind the way the origin heard them', () => {
    /** Headers that Node's fetch adds. */
    const ADDED = /^(?:accept|accept-language|accept-encoding|sec-fetch-mode|user-agent|content-length|transfer-encoding|cache-control|pragma|referer)$/;
    const own = (headers) => Object.fromEntries(Object.entries(headers).filter(([name]) => !ADDED.test(name)));
    for (const [i, heard] of under['arguments of every kind'].entries()) {
      const r = captured.find((e) => e.url.includes(`case=kind-${i}.`));
      if (typeof heard === 'string') {
        assert.equal(r.state, 'error', `${i}: ${heard}`);
        continue;
      }
      const [method, url, headers, body] = heard;
      assert.deepEqual([r.method, r.url.replace(/#.*/, ''), r.reqBody ?? ''], [method, origins[1].url + url, body], `${i}`);
      assert.deepEqual(own(r.reqHeaders), own(headers), `${i}`);
      if (r.reqHeaders.accept) assert.equal(r.reqHeaders.accept, headers.accept);
    }
  });

  it('uploads that nobody took', () => {
    assert.equal(one('refused').state, 'error');
    assert.match(one('refused').error, /ECONNREFUSED/);
    const full = one('full');
    assert.deepEqual([full.state, full.status, full.resBody], ['done', 413, 'too large']);
  });

  it('a stream the app left, as cancelled, with what had arrived', () => {
    const r = one('left');
    assert.equal(r.state, 'done');
    assert.equal(r.status, 200);
    assert.equal(r.cancelled, true);
    assert.match(r.resBody, /^drop /);
  });

  it('an abort and a lost connection as errors that keep the answer so far', () => {
    assert.equal(one('aborted').state, 'error');
    assert.match(one('aborted').error, /abort/i);
    for (const name of ['cut-fetch', 'cut-http']) {
      const r = one(name);
      assert.equal(r.state, 'error', name);
      assert.equal(r.status, 200, name);
      assert.equal(r.resBody, 'only this', name);
      assert.ok(r.error, name);
    }
    const given = one('given-up');
    assert.equal(given.state, 'error');
    assert.equal(given.status, undefined);
  });

  it('a redirect as one call, with its hops', () => {
    const r = one('moved');
    assert.equal(r.resBody, 'plain text');
    assert.deepEqual(
      r.hops.map((h) => [h.method, h.status, h.url.replace(/^.*case=/, '')]),
      [
        ['GET', 302, 'moved'],
        ['GET', 200, 'target'],
      ]
    );
    assert.equal(byCase('target').length, 0);
  });

  it('calls that never went out, with the reason', () => {
    for (const name of ['relative', 'bad']) {
      const r = one(name);
      assert.equal(r.state, 'error');
      assert.ok(r.error, name);
    }
    assert.equal(one('relative').url, '/refused?case=relative');
  });

  it('a body the app has written over since', () => {
    assert.equal(one('overwritten').resBody, 'plain text');
  });

  it('no more of a compressed body than the limit', () => {
    const r = one('bomb');
    assert.equal(r.resBody, 'a'.repeat(BODY_LIMIT));
    assert.equal(r.resBodyTruncated, true);
  });

  it('a packed body unpacked, and what is wrong with one that is none', () => {
    assert.equal(one('gzip').resBody, 'unpacked');
    assert.equal(one('packed-twice').resBody, 'unpacked twice');
    const { state, status, error, resBody } = one('not-packed');
    assert.deepEqual([state, status, resBody], ['error', 200, 'no gzip at all']);
    assert.match(error, /incorrect header check/);
  });

  it('the answer that the app gets, when a dispatcher of its own changes that', () => {
    assert.equal(one('louder').resBody, 'PLAIN TEXT');
  });

  it('text as text: in its own charset, and cut between two characters', () => {
    assert.equal(one('latin1').resBody, 'café');
    const r = one('japanese');
    assert.equal(r.resBodyEncoding, 'utf8');
    assert.equal(r.resBody, JAPANESE.slice(0, 333));
    assert.equal(r.resBodySize, 9000);
  });

  it('a handshake as done once it is through', () => {
    const r = one('handshake');
    assert.equal(r.status, 101);
    assert.equal(r.state, 'done');
  });
});

describe('a process as a whole', () => {
  const run = (script, prefix) => spawnSync(process.execPath, [...prefix, '-e', script], { encoding: 'utf8', timeout: 20_000 });
  const both = (script, flags = []) => [run(script, flags), run(script, [CLI, '--port', '0', '--', process.execPath, ...flags])];

  it('prints what it prints: netbridge has nothing to say on stdout', () => {
    const [plain, wrapped] = both('console.log(JSON.stringify({ ok: true }))');
    assert.equal(plain.stdout, '{"ok":true}\n');
    assert.equal(wrapped.stdout, plain.stdout);
  });

  it('crashes on an http error nobody handles', () => {
    for (const r of both("require('http').get('http://127.0.0.1:1/')")) {
      assert.equal(r.status, 1);
      assert.match(r.stderr, /Unhandled 'error' event[\s\S]*ECONNREFUSED/);
    }
  });

  it('ends by itself after an upload', () => {
    const script = `
      const server = require('http').createServer((req, res) => req.resume().on('end', () => res.end('stored')));
      server.listen(0, '127.0.0.1', async () => {
        const form = new FormData();
        form.set('file', new Blob([Buffer.alloc(1_000_000)]), 'photo.jpg');
        const res = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST', body: form });
        console.log(await res.text());
        server.close();
      });
    `;
    for (const r of both(script)) assert.deepEqual([r.stdout, r.status], ['stored\n', 0]);
  });

  it('starts without undici, which takes a while to load, until it makes a call', () => {
    const [plain, wrapped] = both("console.log(process.moduleLoadList.some((name) => name.includes('undici/undici')))");
    assert.equal(wrapped.stdout, plain.stdout);
  });

  /** Node 18 has a module in its list before that is loaded. So there it is all loaded at the start. */
  const tellsTooEarly = process.version.startsWith('v18.');
  it('starts with no more of what Node has for calls than it does alone, and sees nothing of the wait for that', { skip: tellsTooEarly }, () => {
    const script = `
      const list = process.moduleLoadList;
      const names = ['http', 'https', 'http2', 'tls', 'crypto', 'zlib', 'child_process', 'worker_threads', 'perf_hooks', 'tty', 'v8'];
      const looks = () => [Array.isArray(list), String(Object.getPrototypeOf(list[Symbol.iterator]())), JSON.stringify(list).length > 2, require('util').inspect(list).slice(0, 12)];
      console.log(names.filter((name) => list.includes('NativeModule ' + name)), looks());
      for (const name of names) require(name);
      console.log(names.filter((name) => list.includes('NativeModule ' + name)), looks(), Object.getPrototypeOf(list) === Array.prototype);
    `;
    const [plain, wrapped] = both(script);
    assert.equal(plain.stdout.trim().split('\n').pop().endsWith('true'), true, plain.stderr);
    assert.equal(wrapped.stdout, plain.stdout, wrapped.stderr);
  });

  it('gets the very response that Node made, not a copy', () => {
    const script = `
      const server = require('http').createServer((req, res) => {
        res.sendDate = false;
        res.end('ok');
      });
      server.listen(0, '127.0.0.1', async () => {
        const { port } = server.address();
        const res = await fetch('http://127.0.0.1:' + port);
        console.log(require('util').inspect(res, { depth: 0 }).replaceAll(port, ''), Reflect.ownKeys(res).map(String), await res.text());
        process.exit();
      });
    `;
    const [plain, wrapped] = both(script);
    assert.match(plain.stdout, /ok\n$/, plain.stderr);
    assert.equal(wrapped.stdout, plain.stdout, wrapped.stderr);
  });

  it('holds no copy of the bodies of its calls, also when it keeps the responses', () => {
    const script = `
      const http = require('http');
      const body = 'z'.repeat(200000);
      const server = http.createServer((req, res) => req.resume().on('end', () => res.end(body)));
      server.listen(0, '127.0.0.1', async () => {
        const { address: host, port } = server.address();
        const before = process.memoryUsage().arrayBuffers;
        const kept = [];
        const post = (resolve) => {
          const req = http.request({ host, port, method: 'POST' }, (res) => {
            kept.push(req, res);
            res.resume().on('end', resolve);
          });
          req.end(body);
        };
        for (let i = 0; i < 50; i++) {
          const res = await fetch('http://' + host + ':' + port);
          await res.text();
          kept.push(res);
          await new Promise(post);
        }
        // The first time can leave some of it for later.
        for (let i = 0; i < 4; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          gc();
        }
        console.log(kept.length, Math.round((process.memoryUsage().arrayBuffers - before) / 1e6));
        process.exit();
      });
    `;
    for (const { stdout, stderr } of both(script, ['--expose-gc'])) {
      const [things, megabytes] = stdout.trim().split(' ').map(Number);
      assert.equal(things, 150, stderr);
      assert.ok(megabytes <= 2, `${megabytes} MB of the 30 that went back and forth`);
    }
  });

  // In development React goes through all that a page has waited for, and stops at bytes that were moved away.
  it('has no emptied bytes in what was waited for', () => {
    const script = `
      const promises = [];
      const init = (id, type, trigger, promise) => type === 'PROMISE' && promises.push(promise);
      const hook = require('async_hooks').createHook({ init });
      const server = require('http').createServer((req, res) => res.end('z'.repeat(5000)));
      server.listen(0, '127.0.0.1', async () => {
        hook.enable();
        await (await fetch('http://127.0.0.1:' + server.address().port)).text();
        hook.disable();
        const results = await Promise.all(promises.map((promise) => Promise.race([promise, null]).catch(() => null)));
        console.log(results.filter((result) => result?.value instanceof Uint8Array && result.value.length === 0).length);
        process.exit();
      });
    `;
    // Node 21 leaves some of its own.
    const [plain, wrapped] = both(script);
    assert.match(plain.stdout, /^\d+\n$/, plain.stderr);
    assert.equal(wrapped.stdout, plain.stdout, wrapped.stderr);
  });

  it('reads all of what is piped into it', { skip: process.platform === 'win32' }, () => {
    const script = "console.log(require('fs').readFileSync(0).length)";
    for (let i = 0; i < 5; i++) {
      const r = spawnSync('sh', ['-c', 'head -c 1000000 /dev/zero | "$0" "$@"', process.execPath, CLI, '--port', '0', '--', process.execPath, '-e', script], {
        encoding: 'utf8',
      });
      assert.equal(r.stdout, '1000000\n', r.stderr);
    }
  });

  // From 20 on Node cancels the body of a response that nobody holds anymore.
  it('has what Node has of a body it has no more response for, and can still abort it', () => {
    const script = `
      const drip = (_, res) => res.on('close', () => clearInterval(timer)) && (timer = setInterval(() => res.write('x'), 10));
      let timer;
      const server = require('http').createServer((req, res) => (req.url === '/drip' ? drip(req, res) : res.end('z'.repeat(100_000))));
      const collect = async () => {
        for (let i = 0; i < 5; i++) {
          gc();
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      server.listen(0, '127.0.0.1', async () => {
        const url = 'http://127.0.0.1:' + server.address().port;
        const body = await (async () => (await fetch(url)).body)();
        const controller = new AbortController();
        const reason = new Error('enough');
        const res = await fetch(url + '/drip', { signal: controller.signal });
        await collect();
        let size = 0;
        for await (const piece of body) size += piece.length;
        setTimeout(() => controller.abort(reason), 20);
        console.log(size, await res.text().catch((err) => err === reason));
        process.exit();
      });
    `;
    const [plain, wrapped] = both(script, ['--expose-gc']);
    assert.match(plain.stdout, /^(?:0|100000) true\n$/, plain.stderr);
    assert.equal(wrapped.stdout, plain.stdout, wrapped.stderr);
  });
});
