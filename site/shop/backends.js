/** What the shop calls: one server that answers for every backend, each after the time it takes. */
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const names = ['Trail jacket', 'Rain shell', 'Wool cap', 'Day pack'];
const products = Array.from({ length: 24 }, (_, i) => ({
  id: 42 + i,
  sku: `SKU-${42 + i}`,
  name: names[i % names.length],
  price: { amount: 4900 + i * 150, currency: 'EUR' },
  stock: { warehouse: 'AMS-1', available: i % 7 },
}));
const [jacket] = products;
const reviews = ['Good fit, dries fast.', 'Kept me dry for three days.', 'Runs a little small.'].map((text, i) => ({ by: `u_${31 + i}`, stars: 5 - i, text }));

/** Path, or method and path: how long it takes, the status, the body. */
const answers = {
  '/v1/me': [140, 200, { id: 'u_19', name: 'Ada', plan: 'pro' }],
  '/v1/products': [210, 200, { data: products, page: { next: 'cur_24', total: 311 } }],
  '/v1/products/42': [150, 200, jacket],
  '/v1/products/42/reviews': [260, 200, { average: 4.6, items: reviews }],
  '/v1/prices': [130, 200, { sku: '42', amount: 4900, currency: 'EUR' }],
  '/v1/cart': [110, 200, { items: [{ sku: '42', qty: 1 }], total: { amount: 4900, currency: 'EUR' } }],
  '/v1/coupons': [90, 503, { error: { code: 'upstream_unavailable', message: 'coupon service did not answer in time' } }],
  '/graphql': [120, 200, { data: { relatedProducts: products.slice(1, 4).map(({ id, name }) => ({ id, name })) } }],
  'POST /v1/orders': [120, 422, { error: { code: 'invalid_field', field: 'shipping.country', message: 'country must be an ISO 3166-1 alpha-2 code' } }],
  'GET /v1/orders': [50, 401, { error: { code: 'token_expired', message: 'log in again' } }],
};

const reply = 'Yes. It keeps you dry in heavy rain, and it packs down small enough for a day pack.';

async function stream(res) {
  await wait(180);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const word of reply.split(/(?<= )/)) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: word } }] })}\n\n`);
    await wait(40);
  }
  res.end('data: [DONE]\n\n');
}

export const backends = http.createServer(async (req, res) => {
  req.resume();
  const { pathname } = new URL(req.url, 'http://backend');
  if (pathname === '/v1/chat') return stream(res);
  const [ms, status, body] = answers[`${req.method} ${pathname}`] ?? answers[pathname] ?? [10, 404, {}];
  await wait(ms);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-request-id': `req_${pathname.length}f3a9c` });
  res.end(JSON.stringify(body));
});
