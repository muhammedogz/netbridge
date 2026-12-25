import { serve } from '@hono/node-server';
import { Hono } from 'hono';

const { ORIGIN, PORT } = process.env;

interface Answer {
  route: string;
}

const app = new Hono();

app.get('/checkout', async (c) => {
  const first: Answer = await (await fetch(`${ORIGIN}/json?call=first`)).json(); // first
  const second: Answer = await (await fetch(`${ORIGIN}/json?call=second`)).json(); // second
  return c.json({ first, second }, 200, { 'x-app': 'shop' });
});

serve({ fetch: app.fetch, port: Number(PORT) });
