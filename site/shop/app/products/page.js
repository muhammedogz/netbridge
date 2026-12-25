import { api, post } from '../../lib/api.js';
import { Layout } from '../layout.js';

const query = 'query RelatedProducts($id: ID!) { relatedProducts(id: $id) { id name } }';

export async function ProductPage() {
  await Promise.all([Layout(), api('auth.shop.test/v1/me')]);
  await api('api.shop.test/v1/products/42');
  await Promise.all([
    api('payments.shop.test/v1/prices?sku=42'),
    api('api.shop.test/v1/products/42/reviews?limit=12'),
    api('search.shop.test/graphql', post({ query, variables: { id: '42' } })),
  ]);
}

export async function ProductsPage() {
  await Promise.all([Layout(), api('api.shop.test/v1/products?limit=24')]);
}
