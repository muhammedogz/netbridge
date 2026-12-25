import { api } from '../../lib/api.js';
import { Layout } from '../layout.js';

export async function CartPage() {
  await Promise.all([
    Layout(),
    api('api.shop.test/v1/cart'),
    api('payments.shop.test/v1/coupons'),
  ]);
}
