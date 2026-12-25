import axios from 'axios';
import Fastify from 'fastify';

const { ORIGIN, PORT } = process.env;
const app = Fastify();

app.get('/checkout', async (_request, reply) => {
  const first = await fetch(`${ORIGIN}/json?call=first`); // first
  const { data: second } = await axios.get(`${ORIGIN}/json?call=second`); // second
  reply.header('x-app', 'shop');
  return { first: await first.json(), second };
});

await app.listen({ port: Number(PORT) });
