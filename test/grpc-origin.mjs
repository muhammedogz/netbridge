import shop from './fixtures/shop.cjs';

const { SHOE, grpc, metadata, startShop } = shop;

/** A gRPC server for the Shop. */
export async function startGrpcOrigin() {
  const { server, port } = await startShop({
    GetProduct(call, answer) {
      const { id } = call.request;
      // The server has a timer for the deadline too, and could be the first to give up.
      if (id === 'late') return clearTimeout(call.call.deadlineTimer);
      if (id === 'none') return answer({ code: grpc.status.NOT_FOUND, details: 'no such product: ü', metadata: metadata({ 'x-reason': 'unknown' }) });
      call.sendMetadata(metadata({ 'x-server': 'one' }));
      answer(null, { ...SHOE, id }, metadata({ 'x-took': '3ms' }));
    },
    ListProducts(call) {
      let sent = 0;
      const timer = setInterval(() => {
        // One that is asked for all of them has no end.
        if (sent === 3 && call.request.id !== 'all') call.end();
        else call.write({ ...SHOE, id: String(++sent) });
      }, 30);
      call.on('close', () => clearInterval(timer)).on('cancelled', () => clearInterval(timer)).on('finish', () => clearInterval(timer));
    },
    AddProducts(call, answer) {
      let count = 0;
      call.on('data', () => count++).on('end', () => answer(null, { count }));
    },
    Chat(call) {
      call.on('data', (product) => call.write(product)).on('end', () => call.end());
    },
  });
  return { address: `127.0.0.1:${port}`, close: () => server.forceShutdown() };
}
