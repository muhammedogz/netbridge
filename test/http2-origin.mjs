import http2 from 'http2';
import zlib from 'zlib';

const { NGHTTP2_INTERNAL_ERROR } = http2.constants;

/** An origin that speaks HTTP/2 without TLS. */
export async function startHttp2Origin() {
  const routes = {
    '/json': (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end('{"from":"origin"}');
    },
    '/echo': (stream, headers) => {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c)).on('end', () => {
        stream.respond({ ':status': 201, 'content-type': 'application/json' });
        stream.end(JSON.stringify([headers[':method'], headers['x-id'], Buffer.concat(chunks).toString()]));
      });
    },
    '/push': (stream, headers) => {
      stream.pushStream({ ':path': '/pushed', ':scheme': 'http', ':authority': headers[':authority'] }, (error, pushed) => {
        if (error) return;
        pushed.on('error', () => {});
        pushed.respond({ ':status': 200 });
        pushed.write('pushed');
        setTimeout(() => pushed.end('!'), 400);
      });
      setTimeout(() => {
        stream.respond({ ':status': 200 });
        stream.end('asked for');
      }, 100);
    },
    '/gzip': (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      stream.end(zlib.gzipSync('unpacked'));
    },
    '/trailers': (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'text/plain' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'x-sum': '42' }));
      stream.end('with trailers');
    },
    '/empty': (stream) => stream.respond({ ':status': 204 }, { endStream: true }),
    '/drip': (stream, headers) => {
      stream.respond({ ':status': 200, 'content-type': 'text/plain' });
      let left = headers[':path'].includes('forever') ? Infinity : 4;
      const timer = setInterval(() => {
        if (stream.destroyed || stream.closed) clearInterval(timer);
        else if (left-- > 0) stream.write('drop ');
        else stream.end();
      }, 40);
    },
    '/half': (stream) => {
      // While it waits for trailers, close() can't bring the body to a proper end first.
      stream.respond({ ':status': 200, 'content-type': 'text/plain' }, { waitForTrailers: true });
      stream.write('half');
      setTimeout(() => stream.close(NGHTTP2_INTERNAL_ERROR), 100);
    },
    '/torn': (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'text/plain' });
      stream.write('torn');
      setTimeout(() => stream.session.destroy(), 100);
    },
    '/refused': (stream) => stream.close(NGHTTP2_INTERNAL_ERROR),
    '/gone': (stream) => stream.session.destroy(),
    '/hang': () => {},
  };
  const server = http2.createServer();
  const sessions = new Set();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session)).on('error', () => {});
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    routes[headers[':path'].split('?')[0]](stream, headers);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    connections: () => sessions.size,
    close: () => {
      for (const session of sessions) session.destroy();
      server.close();
    },
  };
}
