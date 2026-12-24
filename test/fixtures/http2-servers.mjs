// Servers for HTTP/2 and gRPC, asked by this process itself. Each handler
// makes one call to TARGET_HTTP, tagged ?for=<name>, so that its request is
// recorded. Prints what the clients got as one line of JSON.
import { EventEmitter, once } from 'node:events';
import http2 from 'node:http2';

const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR } = http2.constants;
const call = async (name) => (await fetch(`${process.env.TARGET_HTTP}/json?for=${name}`)).text();
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nameOf = (path) => path.slice(1);
/** Has an event for each request that isn't going to be answered. */
const leftOpen = new EventEmitter();

/** What the app does with a stream, by the path it is asked for. */
const streams = {
  plain: (stream) => stream.respond({ ':status': 201, 'X-By': 'stream' }) ?? stream.end('done'),
  empty: (stream) => stream.respond({ ':status': 204 }, { endStream: true }),
  trailers(stream) {
    stream.respond({ ':status': 200 }, { waitForTrailers: true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'x-sum': '42' }));
    stream.end('done');
  },
  left: () => leftOpen.emit('left'),
  reset(stream) {
    stream.respond({ ':status': 200 });
    stream.write('half');
    setTimeout(() => stream.close(NGHTTP2_INTERNAL_ERROR), 50);
  },
};
const onStream = async (stream, headers) => {
  const name = nameOf(headers[':path']);
  if (name.startsWith('request')) return;
  stream.on('error', () => {});
  if (name === 'body') {
    let text = '';
    stream.on('data', (piece) => (text += piece));
    stream.on('end', () => call(name).then(() => stream.respond({ ':status': 200 }) ?? stream.end(text)));
    return;
  }
  await call(name);
  if (!stream.destroyed) (streams[name] ?? streams.plain)(stream);
};
const onRequest = async (req, res) => {
  const name = nameOf(req.url);
  if (!name.startsWith('request')) return;
  await call(name);
  if (name === 'request-left') leftOpen.emit(name);
  else if (name === 'request-empty') res.writeHead(204).end();
  else res.writeHead(202, { 'x-by': 'request' }).end('done');
};

/** Ask a server for a path; resolves with the status, the text and the trailers of its answer. */
function ask(session, name, body) {
  return new Promise((resolve) => {
    const seen = { text: '' };
    const stream = session.request({ ':path': `/${name}`, ':method': body ? 'POST' : 'GET' });
    stream.on('response', (answer) => (seen.status = answer[':status']));
    stream.on('trailers', (trailers) => (seen.trailers = trailers['x-sum']));
    stream.on('data', (piece) => (seen.text += piece)).on('error', () => {}).on('close', () => resolve(seen));
    stream.end(body);
    if (!name.endsWith('left')) return;
    // Bun 1.2 doesn't tell when such a stream is closed.
    once(leftOpen, name).then(() => stream.close(NGHTTP2_CANCEL)).then(() => resolve(seen));
  });
}

const seen = {};
async function askAll(server, names) {
  const session = http2.connect(`http://127.0.0.1:${await listen(server)}`);
  const answers = await Promise.all(names.map((name) => ask(session, name, name === 'body' ? 'its body' : undefined)));
  for (const [i, name] of names.entries()) seen[name] = answers[i];
  session.close();
}

await askAll(http2.createServer().on('stream', onStream), ['plain', 'body', 'empty', 'trailers', 'left', 'reset']);
await askAll(http2.createServer(onRequest), ['request', 'request-empty', 'request-left']);
await askAll(http2.createServer(onRequest).on('stream', onStream), ['both', 'request-both']);

// @grpc/grpc-js never gets an answer on older versions of Bun.
if (!/^1\.[0-2]\./.test(process.versions.bun ?? '')) {
  const { default: shop } = await import('./shop.cjs');
  const { Shop, SHOE, grpc, startShop } = shop;
  const { port } = await startShop({
    async GetProduct({ request: { id } }, answer) {
      await call(`grpc-${id}`);
      if (id === 'none') answer({ code: grpc.status.NOT_FOUND, details: 'no such product' });
      else if (id !== 'left') answer(null, { ...SHOE, id });
    },
    ListProducts(stream) {
      call('grpc-list').then(() => stream.write(SHOE) && stream.end());
    },
    AddProducts(stream, answer) {
      let count = 0;
      stream.on('data', () => count++).on('end', () => call(`grpc-add-${count}`).then(() => answer(null, { count })));
    },
    Chat: (stream) => stream.end(),
  });
  const client = new Shop(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
  const get = (id, options = {}) => new Promise((resolve) => client.getProduct({ id }, options, (err, product) => resolve(err ? err.code : product.id)));
  const list = () => new Promise((resolve) => client.listProducts({}).on('data', () => {}).on('status', ({ code }) => resolve(code)));
  const add = () =>
    new Promise((resolve) => {
      const stream = client.addProducts((_err, { count }) => resolve(count));
      stream.write({ id: '1' });
      stream.end({ id: '2' });
    });
  seen.grpc = await Promise.all([get('a'), get('b'), get('none'), get('left', { deadline: Date.now() + 400 }), list(), add()]);
}
await sleep(100);
console.log(`[servers] ${JSON.stringify(seen)}`);
process.exit();
