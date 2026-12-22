// Servers that are more than a plain http one, asked by this process itself.
// Each handler makes one call to TARGET_ORIGIN, tagged ?for=<name>, so that
// its request is recorded. Prints what the clients got as one line of JSON,
// and stays, for as long as its servers do, until it is stopped.
import http from 'http';
import http2 from 'http2';
import net from 'net';

const target = process.env.TARGET_ORIGIN;
const call = async (name) => (await fetch(`${target}/json?for=${name}`)).text();
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET, or what `options` say; resolves with the headers and the text of the answer. */
const ask = (port, options, body) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, agent: false, ...options }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c)).on('end', () => resolve({ headers: res.headers, text }));
    });
    req.on('continue', () => req.end(body)).on('error', reject);
    if (!options.headers?.expect) req.end(body);
  });

const PAGE = '<html><body>page</body></html>';
const document = { 'sec-fetch-dest': 'document' };
/** One object for every answer, as apps have it. */
const HEADERS = Object.freeze({ 'Content-Type': 'text/html', 'Content-Length': String(PAGE.length) });

const cases = {
  async http2() {
    const server = http2.createServer(async (req, res) => {
      await call(req.url.slice(1));
      if (req.url !== '/h2-left') res.end('over HTTP/2');
    });
    const client = http2.connect(`http://127.0.0.1:${await listen(server)}`);
    const answered = client.request({ ':path': '/h2' });
    let text = '';
    for await (const piece of answered) text += piece;
    const left = client.request({ ':path': '/h2-left' });
    left.on('error', () => {}).resume();
    await sleep(300);
    left.close(http2.constants.NGHTTP2_CANCEL);
    await sleep(100);
    client.destroy();
    return text;
  },

  async expect() {
    const server = http.createServer();
    server.on('checkContinue', async (req, res) => {
      await call('continue');
      res.writeContinue();
      req.resume().on('end', () => res.end('went on'));
    });
    const headers = { expect: '100-continue', 'content-length': '4' };
    return (await ask(await listen(server), { method: 'POST', path: '/continue', headers }, 'body')).text;
  },

  async proxy() {
    const server = http.createServer(async (_req, res) => res.end(await call('proxy')));
    return (await ask(await listen(server), { path: 'http://me:pw@shop.test/cart' })).text;
  },

  // A front server that hands its requests to another one, and pages with one object for their headers.
  async passedOn() {
    const inner = http.createServer(async (req, res) => {
      await call(req.url.slice(1));
      res.writeHead(200, req.url === '/list' ? Object.entries(HEADERS).flat() : HEADERS).end(PAGE);
    });
    const port = await listen(http.createServer((req, res) => inner.emit('request', req, res)));
    const got = [];
    for (const [path, headers] of [['/page-1', document], ['/page-2', document], ['/list', document], ['/data', {}]]) {
      const answer = await ask(port, { path, headers });
      got.push([answer.text.split('<script').length - 1, answer.text.startsWith(PAGE), answer.headers['content-length']]);
    }
    return got;
  },

  // Two requests at once on one connection. The first is never answered, and the client leaves.
  async pipelined() {
    const server = http.createServer(async (req, res) => {
      await call(req.url.slice(1));
      if (req.url === '/second') res.end('never sent');
    });
    const socket = net.connect(await listen(server), '127.0.0.1');
    socket.on('error', () => {}).write('GET /first HTTP/1.1\r\nhost: x\r\n\r\nGET /second HTTP/1.1\r\nhost: x\r\n\r\n');
    await sleep(300);
    socket.destroy();
    await sleep(100);
    return 'left';
  },
};

const seen = {};
for (const [name, run] of Object.entries(cases)) {
  try {
    seen[name] = await run();
  } catch (err) {
    seen[name] = `threw ${err.name}: ${err.message}`;
  }
}
console.log(`[servers] ${JSON.stringify(seen)}`);
