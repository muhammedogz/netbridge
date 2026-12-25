import { api } from '../lib/api.js';

export async function Layout() {
  return api('auth.shop.test/v1/me');
}
