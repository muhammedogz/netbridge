// Calls over gRPC that end in every way there is, made to grpc-origin.mjs,
// each with its name in the metadata, as x-case. The last ones go out over
// HTTP/2 as such, the way clients do it that aren't built on @grpc/grpc-js.
// Prints what the app saw of them as one line of JSON.
import http2 from 'node:http2';
import zlib from 'node:zlib';
import shop from './shop.cjs';

const { Shop, grpc, metadata } = shop;
const { TARGET_GRPC } = process.env;
const client = new Shop(TARGET_GRPC, grpc.credentials.createInsecure());
const packing = new Shop(TARGET_GRPC, grpc.credentials.createInsecure(), { 'grpc.default_compression_algorithm': 2 });
const named = (name) => metadata({ 'x-case': name, authorization: 'Bearer secret' });

const get = (name, request, options = {}, by = client) =>
  new Promise((resolve) => by.getProduct(request, named(name), options, (err, product) => resolve(err ? err.code : product)));
/** The products that come over a stream, and the code it ends with. The app makes them its own. */
const products = (stream) =>
  new Promise((resolve) => {
    const ids = [];
    const take = (product) => {
      ids.push(product.id);
      product.id = 'changed by the app';
      product.self = product;
    };
    stream.on('data', take).on('error', () => {}).on('status', ({ code }) => resolve([ids, code]));
  });

/** An interceptor that has the answer itself, as a cache does: nothing goes out. */
const answering = (options, nextCall) =>
  new grpc.InterceptingCall(nextCall(options), {
    start(_metadata, listener) {
      listener.onReceiveMessage({ id: 'cached' });
      listener.onReceiveStatus({ code: grpc.status.OK, details: 'OK', metadata: metadata({}) });
    },
    sendMessage() {},
    halfClose() {},
  });

/** A message in a frame, as gRPC has it on the wire. */
function frame(message, packed = false) {
  const data = packed ? zlib.gzipSync(message) : message;
  const head = Buffer.alloc(5);
  head[0] = packed ? 1 : 0;
  head.writeUInt32BE(data.length, 1);
  return Buffer.concat([head, data]);
}
/** ProductRequest { id } */
const requestFor = (id) => Buffer.concat([Buffer.from([0x0a, id.length]), Buffer.from(id)]);

const session = http2.connect(`http://${TARGET_GRPC}`);
function overWire(name, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const stream = session.request({
      ':method': 'POST',
      ':path': '/shop.v1.Shop/GetProduct',
      'content-type': 'application/grpc+proto',
      te: 'trailers',
      'x-case': name,
      ...headers,
    });
    const got = {};
    let bytes = 0;
    // An answer that is only an error has its code in the headers.
    stream.on('response', (answer) => (got.code = answer['grpc-status']));
    stream.on('trailers', (trailers) => (got.code = trailers['grpc-status']));
    stream.on('data', (piece) => (bytes += piece.length));
    stream.on('error', reject).on('close', () => resolve({ ...got, bytes }));
    stream.end(body);
  });
}

const cases = {
  unary: () => get('unary', { id: '7' }),
  none: () => get('none', { id: 'none' }),
  late: () => get('late', { id: 'late' }, { deadline: Date.now() + 200 }),
  packed: () => get('packed', { id: 'a long one '.repeat(20) }, {}, packing),
  cached: () => get('cached', { id: '7' }, { interceptors: [answering] }),
  unreadable: () =>
    new Promise((resolve) => {
      const fail = () => {
        throw new Error('no such type');
      };
      client.makeUnaryRequest('/shop.v1.Shop/GetProduct', ({ id }) => requestFor(id), fail, { id: '7' }, named('unreadable'), (err) => resolve(err.code));
    }),
  nobody: () => get('nobody', { id: '7' }, {}, new Shop('127.0.0.1:1', grpc.credentials.createInsecure())),
  list: () => products(client.listProducts({ id: '' }, named('list'))),
  add: () =>
    new Promise((resolve) => {
      const call = client.addProducts(named('add'), (err, summary) => resolve(err ? err.code : summary));
      call.write({ id: '1' });
      call.end({ id: '2', name: 'Hat' });
    }),
  chat() {
    const call = client.chat(named('chat'));
    const all = products(call);
    call.write({ id: 'a' });
    call.end({ id: 'b' });
    return all;
  },
  left() {
    const call = client.listProducts({ id: 'all' }, named('left'));
    call.once('data', () => call.cancel());
    return products(call);
  },
  together: () => Promise.all(['a', 'b', 'c'].map(async (id) => (await get(`together-${id}`, { id })).id)),
  wire: () => overWire('wire', frame(requestFor('7'))),
  'wire-none': () => overWire('wire-none', frame(requestFor('none'))),
  'wire-packed': () => overWire('wire-packed', frame(requestFor('x'.repeat(100)), true), { 'grpc-encoding': 'gzip' }),
};

// @grpc/grpc-js never gets an answer on older versions of Bun.
const wireOnly = /^1\.[0-2]\./.test(process.versions.bun ?? '');
const seen = {};
for (const [name, run] of Object.entries(cases)) if (!wireOnly || name.startsWith('wire')) seen[name] = await run();
console.log(`[grpc] ${JSON.stringify(seen)}`);
setTimeout(() => process.exit(), 100);
