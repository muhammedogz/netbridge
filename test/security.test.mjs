/**
 * The collector listens on 127.0.0.1, but any web page the developer has
 * open can still reach it through the browser. These cases replay what such a
 * page can do: CORS "simple" POSTs that skip the preflight, DNS rebinding,
 * where the page's own hostname resolves to 127.0.0.1, and GETs that it can't
 * read, but can time.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import path from 'path';
import { FIXTURES, runCli, settled, startOrigin } from './helpers.mjs';

let origin;
let nb;

/** A raw request, so Host and Origin can be set freely (fetch forbids Host). */
function raw(method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: nb.port, method, path: urlPath, headers }, (res) => {
      const { statusCode: status, headers } = res;
      if (headers['content-type'] === 'text/event-stream') {
        resolve({ status, headers }); // it has no end
        return res.destroy();
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const FAKE = JSON.stringify({
  id: 'injected-1',
  phase: 'end',
  ts: 1,
  pid: 1,
  source: 'fetch',
  method: 'GET',
  url: 'https://attacker.example/pwn',
  status: 200,
});

before(async () => {
  origin = await startOrigin();
  nb = await runCli({
    command: [process.execPath, path.join(FIXTURES, 'basic.mjs')],
    env: { TARGET_ORIGIN: origin.url },
  });
  await nb.waitForRequests((l) => l.length >= 5 && l.every(settled));
});

after(async () => {
  await nb?.stop();
  await origin?.close();
});

describe('/ingest', () => {
  it('rejects a drive-by text/plain POST from a web page', async () => {
    const res = await raw('POST', '/ingest', { origin: 'https://evil.example', 'content-type': 'text/plain' }, FAKE);
    assert.equal(res.status, 403);
    assert.ok(!(await nb.requests()).some((r) => r.id === 'injected-1'), 'fake entry not stored');
  });

  it('rejects a POST without the per-run token', async () => {
    const res = await raw('POST', '/ingest', { 'content-type': 'application/x-ndjson' }, FAKE);
    assert.equal(res.status, 401);
  });

  it('rejects a wrong token', async () => {
    const res = await raw('POST', '/ingest', { 'x-netbridge-token': 'guess' }, FAKE);
    assert.equal(res.status, 401);
  });
});

describe('DNS rebinding', () => {
  for (const urlPath of ['/api/requests', '/events', '/', '/api/config']) {
    it(`refuses ${urlPath} for a foreign Host`, async () => {
      const res = await raw('GET', urlPath, { host: `rebind.evil.example:${nb.port}` });
      assert.equal(res.status, 403);
      assert.ok(!res.body.includes('super-secret') && !res.body.includes('/json'), 'no captured data leaked');
    });
  }

  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    it(`serves Host ${host}`, async () => {
      const res = await raw('GET', '/api/health', { host: `${host}:${nb.port}` });
      assert.equal(res.status, 200);
    });
  }
});

describe('a page of another origin', () => {
  // The browser adds this by itself. A script in the app's own pages, on another port, is `same-site`.
  const from = (site, more) => ({ 'sec-fetch-site': site, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty', ...more });
  const DATA = ['/api/requests', '/api/requests?q=json', '/api/requests/x', '/api/health', '/api/config', '/api/mocks', '/events'];

  for (const site of ['cross-site', 'same-site']) {
    it(`gets nothing of the captures (${site})`, async () => {
      // A path that only becomes one of ours once it is read as a url is one, too.
      for (const urlPath of [...DATA, '//x/api/requests', '/assets/../api/requests', '/%2e%2e/events', '/\\x/api/requests']) {
        assert.equal((await raw('GET', urlPath, from(site))).status, 403, urlPath);
      }
      for (const dest of ['document', 'iframe', 'script']) assert.equal((await raw('GET', '/api/requests', from(site, { 'sec-fetch-dest': dest }))).status, 403, dest);
    });
  }

  it("can't tell from the answer whether a search finds something", async () => {
    const found = (await raw('GET', '/api/requests?q=/json')).body;
    assert.ok(JSON.parse(found).length > 0);
    const [hit, miss] = await Promise.all(['/json', 'nowhere'].map((q) => raw('GET', `/api/requests?q=${q}`, from('cross-site'))));
    assert.equal(hit.body, miss.body);
  });

  it('gets the files of the UI: the overlay is in pages of the app, and the DevTools panel shows the rest', async () => {
    for (const urlPath of ['/', '/overlay.html', '/overlay.js']) {
      const { status, headers } = await raw('GET', urlPath, from('cross-site'));
      assert.deepEqual([status, headers['cross-origin-resource-policy']], [200, undefined], urlPath);
    }
  });

  it('is none of these: the UI, the address bar, an extension with access, a script', async () => {
    for (const headers of [from('same-origin'), from('none'), {}]) {
      for (const urlPath of ['/api/requests', '/api/health', '/events']) assert.equal((await raw('GET', urlPath, headers)).status, 200, urlPath);
    }
  });
});

describe('what a browser does with an answer', () => {
  it('keeps captures off the disk, and out of the pages of others', async () => {
    for (const urlPath of ['/api/requests', '/api/health', '/api/mocks', '/events']) {
      const { headers } = await raw('GET', urlPath);
      const { 'cache-control': cache, 'cross-origin-resource-policy': policy, 'x-content-type-options': type } = headers;
      assert.deepEqual([cache, policy, type], ['no-store', 'same-origin', 'nosniff'], urlPath);
    }
  });

  it('runs no script in the UI that is written into the page', async () => {
    for (const urlPath of ['/', '/overlay.html']) {
      const { headers, body } = await raw('GET', urlPath);
      const [policy] = headers['content-security-policy'].split('; frame-ancestors ');
      assert.equal(policy, "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'");
      // So there must be none of ours.
      assert.doesNotMatch(body, /<script>|<style|\son\w+=|\sstyle=/);
      for (const [, file] of body.matchAll(/(?:src|href)="([^"]+)"/g)) assert.equal((await raw('GET', file)).status, 200, file);
    }
  });
});

describe('/api/clear', () => {
  it('rejects a cross-site POST', async () => {
    const res = await raw('POST', '/api/clear', { origin: 'https://evil.example', 'content-type': 'text/plain' });
    assert.equal(res.status, 403);
    assert.ok((await nb.requests()).length >= 5, 'buffer untouched');
  });

  it('rejects another local origin (a different dev server on this machine)', async () => {
    const res = await raw('POST', '/api/clear', { origin: 'http://localhost:3000' });
    assert.equal(res.status, 403);
  });
});

describe('/api/resend', () => {
  it('rejects another local origin', async () => {
    const res = await raw(
      'POST',
      '/api/resend',
      { origin: 'http://localhost:3000', 'content-type': 'application/json' },
      JSON.stringify({ method: 'GET', url: `${origin.url}/json` })
    );
    assert.equal(res.status, 403);
  });
});

describe('the UI itself', () => {
  it('may clear from its own origin', async () => {
    const res = await raw('POST', '/api/clear', { origin: `http://localhost:${nb.port}` });
    assert.equal(res.status, 204);
  });
});

describe('NETBRIDGE_ALLOWED_HOSTS', () => {
  it('serves and accepts POSTs from a listed remote-dev host', async () => {
    const other = await runCli({
      command: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
      env: { NETBRIDGE_ALLOWED_HOSTS: 'box.example.dev, https://Other.test/' },
    });
    const get = (host, headers = {}, method = 'GET', urlPath = '/api/health') =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: other.port, method, path: urlPath, headers: { host, ...headers } },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end();
      });
    try {
      assert.equal(await get('box.example.dev'), 200);
      assert.equal(await get('other.test'), 200, 'listed the way an address bar shows it');
      assert.equal(await get('box.example.dev', { origin: 'https://box.example.dev' }, 'POST', '/api/clear'), 204);
      assert.equal(await get('rebind.evil.example'), 403, 'unlisted hosts still refused');
    } finally {
      await other.stop();
    }
  });
});
