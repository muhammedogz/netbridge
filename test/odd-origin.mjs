import http from 'http';
import zlib from 'zlib';

export const JAPANESE = '日本語'.repeat(1000);

/** An origin that does what real ones do now and then, and tells what it saw. */
export async function startOddOrigin() {
  const seen = new Set();
  const bomb = zlib.brotliCompressSync(Buffer.alloc(32 * 1024 * 1024, 'a'), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
  const routes = {
    '/echo'(req, res, name) {
      const chunks = [];
      req.once('data', () => seen.add(`first piece of ${name}`));
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const { method, url, headers } = req;
        res.end(JSON.stringify({ method, url, id: headers['x-id'], referer: headers.referer, body: Buffer.concat(chunks).toString() }));
      });
    },
    '/got'(req, res) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c)).on('end', () => {
        const { 'content-type': type = null, 'content-length': length = null } = req.headers;
        res.end(JSON.stringify([type, length, Buffer.concat(chunks).toString()]));
      });
    },
    '/heard'(req, res) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c)).on('end', () => {
        const { host, connection, ...headers } = req.headers;
        res.end(JSON.stringify([req.method, req.url, headers, Buffer.concat(chunks).toString()]));
      });
    },
    '/seen'(req, res) {
      const { searchParams } = new URL(req.url, 'http://x');
      const what = searchParams.get('what');
      const answer = (tries) => (seen.has(what) || !tries ? res.end(String(seen.has(what))) : setTimeout(answer, 20, tries - 1));
      answer(searchParams.get('now') ? 0 : 100);
    },
    '/full'(req) {
      req.resume().socket.write('HTTP/1.1 413 Payload Too Large\r\nconnection: close\r\ncontent-length: 9\r\n\r\ntoo large');
      // Node would hang up at once, and that can take the answer away from a client that is still writing.
      setTimeout(() => req.socket.destroy(), 100);
    },
    '/empty': (_req, res) => res.writeHead(204).end(),
    '/flood'(_req, res, name) {
      const megabyte = Buffer.alloc(1024 * 1024, 'x');
      let left = 60;
      const write = () => {
        while (left-- > 0) if (!res.write(megabyte)) return res.once('drain', write);
        seen.add(`all of ${name}`);
        res.end();
      };
      res.on('close', () => seen.add(`end of ${name}`));
      write();
    },
    '/drip'(_req, res, name) {
      const timer = setInterval(() => res.write('drop '), 20);
      res.on('close', () => {
        clearInterval(timer);
        seen.add(`end of ${name}`);
      });
    },
    '/cut'(req, res) {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
      res.write('only this', () => setTimeout(() => req.socket.destroy(), 20));
    },
    '/moved': (_req, res) => res.writeHead(302, { location: '/plain?case=target' }).end('moved'),
    '/sized': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '9' }).end('ten bytes'),
    '/plain': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('plain text'),
    '/999': (_req, res) => res.writeHead(999, 'Request denied').end('denied'),
    '/bomb': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'br' }).end(bomb),
    '/latin1': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain; charset=ISO-8859-1' }).end(Buffer.from('caf\u00e9', 'latin1')),
    '/japanese': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(JAPANESE),
    '/json': (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"from":"origin"}'),
    '/cookies': (_req, res) => res.writeHead(201, 'Made', ['set-cookie', 'a=1', 'set-cookie', 'b=2', 'x-o', '1']).end('two cookies'),
    '/gzip': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end(zlib.gzipSync('unpacked')),
    '/packed-twice'(_req, res) {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip, br' }).end(zlib.brotliCompressSync(zlib.gzipSync('unpacked twice')));
    },
    '/not-packed': (_req, res) => res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end('no gzip at all'),
    '/page': (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>title</h1><p>text</p>'),
    '/parts'(_req, res) {
      res.writeHead(200, { 'content-type': 'text/plain' }).write('one part, ');
      setTimeout(() => res.end('the rest a moment later'), 50);
    },
    '/hang'() {},
  };
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const route = routes[pathname] ?? (() => res.writeHead(404).end());
    route(req, res, searchParams.get('case'));
  });
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');
    socket.on('data', (data) => socket.write(`${data} pong`));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
