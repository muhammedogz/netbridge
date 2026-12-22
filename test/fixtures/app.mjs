// An app server for the correlation, mock and overlay tests: each route makes
// outbound calls to TARGET_ORIGIN while handling the request.
import http from 'http';
import { createRequire } from 'module';

const target = process.env.TARGET_ORIGIN;
// Where a Next.js build manifest would be (server action names).
if (process.env.APP_CWD) process.chdir(process.env.APP_CWD);
const require = createRequire(import.meta.url);

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

async function fetchText(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.text() };
}

const routes = {
  // Two identical calls in sequence, then one over http: a duplicate and
  // two sequential steps.
  async '/page'() {
    await fetchText(`${target}/json`);
    await fetchText(`${target}/json`);
    await httpGet(`${target}/json?via=http`);
    return 'page done';
  },
  async '/mocked'() {
    const viaFetch = await fetchText(`${target}/mock-me`);
    const viaHttp = await httpGet(`${target}/mock-me`);
    return JSON.stringify({ fetch: viaFetch, http: viaHttp });
  },
  async '/fail'() {
    try {
      await fetch(`${target}/json?fail`);
      return 'no error';
    } catch (err) {
      return `failed: ${err.cause?.message ?? err.message}`;
    }
  },
  // Calls carrying JWTs: an expired bearer token over fetch, a DPoP proof over http.
  async '/tokens'() {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const jwt = (claims) => `${b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64(claims)}.c2ln`;
    const now = Math.floor(Date.now() / 1000);
    const access = jwt({ iss: 'https://idp.test', sub: 'u1', aud: 'gateway', azp: 'console', exp: now - 300, scope: 'openid' });
    await fetch(`${target}/json?tokens=fetch`, { headers: { authorization: `Bearer ${access}` } });
    await new Promise((resolve, reject) => {
      http
        .get(`${target}/json?tokens=http`, { headers: { dpop: jwt({ htm: 'GET', htu: `${target}/json`, iat: now, jti: 'j1' }), cookie: `t=${access}` } }, (r) => {
          r.resume();
          r.on('end', resolve);
        })
        .on('error', reject);
    });
    return 'tokens done';
  },
  // Stands in for a server action: Next.js answers a POST carrying next-action.
  async '/action'() {
    await fetchText(`${target}/json?for=action`);
    return 'action done';
  },
  // A body that trickles in over ~1s: shows up early, status first.
  async '/stream'() {
    return (await fetchText(`${target}/slow`)).body;
  },
  async '/undici'() {
    const undici = require('undici');
    const res = await undici.request(`${target}/json?via=undici`);
    return await res.body.text();
  },
  // Has seen enough once the headers are in.
  async '/undici-left'() {
    const { body } = await require('undici').request(`${target}/slow?via=undici`);
    body.on('error', () => {}).destroy();
    return 'left';
  },
};

// One connection for everybody: a call may have to wait for another request's.
let pool;

const server = http.createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/on-end') {
    // Works on the body once it is in, the way of a plain Node server.
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      await fetchText(`${target}/json?for=${Buffer.concat(chunks)}`);
      res.end('done');
    });
    return;
  }
  if (path === '/pool') {
    pool ??= new (require('undici').Pool)(target, { connections: 1 });
    const answer = await pool.request({ path: `/slow-ish${new URL(req.url, target).search}`, method: 'GET' });
    await answer.body.dump();
    res.end('done');
    return;
  }
  if (path === '/html') {
    await fetchText(`${target}/json?for=html`);
    const html = '<!doctype html><html><body><h1>app</h1></body></html>';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (path === '/later') {
    // Work after the response: a call right away still belongs to the
    // request; one from a timer long after it (a telemetry flush) does not.
    res.end('sent');
    fetchText(`${target}/json?soon`).catch(() => {});
    setTimeout(() => fetchText(`${target}/json?late`).catch(() => {}), 3500);
    return;
  }
  if (path === '/html-twice') {
    // A defensive second end(): a no-op in Node, so it must stay one.
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>twice</body></html>');
    res.end();
    return;
  }
  if (path === '/html-404') {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body>missing</body></html>');
    return;
  }
  if (path === '/origin-post') {
    // A mocked POST that forwards the browser's Origin header.
    const body = await new Promise((resolve, reject) => {
      const req = http.request(`${target}/mock-me`, { method: 'POST', headers: { origin: 'http://localhost:3000' } }, (r) => {
        let b = '';
        r.on('data', (c) => (b += c));
        r.on('end', () => resolve(`${r.statusCode} ${b}`));
      });
      req.on('error', reject);
      req.end('{}');
    });
    res.end(body);
    return;
  }
  if (path === '/http-post') {
    const body = await new Promise((resolve) => {
      const req = http.request(`${target}/echo`, { method: 'POST' }, (r) => {
        r.resume();
        r.on('end', () => resolve(`status ${r.statusCode}`));
      });
      req.on('error', (err) => resolve(`error ${err.message}`));
      req.end('side effect');
    });
    res.end(body);
    return;
  }
  const route = routes[path];
  if (!route) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await route();
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(body);
  } catch (err) {
    res.writeHead(500).end(String(err));
  }
});
server.listen(0, '127.0.0.1');
