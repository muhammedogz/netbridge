import { api, post } from '../../lib/api.js';
import { session } from '../../lib/session.js';

export async function createOrder() {
  await api('api.shop.test/v1/orders', post({
    items: [{ sku: '42', qty: 1 }],
    shipping: { country: 'Germany', city: 'Berlin' },
  }));
}

export async function listOrders() {
  await api('api.shop.test/v1/orders', { headers: session });
}
