// The Shop of shop.proto, for its server and its clients.
const path = require('path');
const grpc = require('@grpc/grpc-js');
const loader = require('@grpc/proto-loader');

const definition = loader.loadSync(path.join(__dirname, 'shop.proto'), { longs: String, enums: String, defaults: true });
exports.Shop = grpc.loadPackageDefinition(definition).shop.v1.Shop;
exports.grpc = grpc;

exports.SHOE = {
  id: '7',
  name: 'Shoe ü',
  price: { cents: '9007199254740993', currency: 'EUR' },
  tags: ['new', 'red'],
  kind: 'SHOE',
  weight: 0.5,
  image: Buffer.from([0, 255]),
  sizes: { m: 3 },
};

/** Metadata from an object. */
exports.metadata = (values) => grpc.Metadata.fromHttp2Headers(values);

/** Start a server for the Shop; resolves with it and its port. */
exports.startShop = async (handlers) => {
  const server = new grpc.Server();
  server.addService(exports.Shop.service, handlers);
  const port = await new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, bound) => (err ? reject(err) : resolve(bound)));
  });
  return { server, port };
};
