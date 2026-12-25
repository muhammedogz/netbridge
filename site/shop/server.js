import http from 'node:http';
import { ask } from './app/api/ask.js';
import { createOrder, listOrders } from './app/api/orders.js';
import { stock } from './app/api/stock.js';
import { CartPage } from './app/cart/page.js';
import { ProductPage, ProductsPage } from './app/products/page.js';

const routes = {
  'GET /products': [ProductsPage, 200],
  'GET /products/42': [ProductPage, 200],
  'GET /cart': [CartPage, 200],
  'POST /api/orders': [createOrder, 422],
  'GET /api/orders': [listOrders, 401],
  'GET /api/ask': [ask, 200],
  'GET /api/stock': [stock, 502],
};

http
  .createServer(async (req, res) => {
    const [run, status] = routes[`${req.method} ${req.url}`] ?? [() => {}, 404];
    await run();
    res.writeHead(status, { 'content-type': req.url.startsWith('/api/') ? 'application/json' : 'text/html' }).end();
  })
  .listen(Number(process.env.PORT), () => console.log('ready'));
