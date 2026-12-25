import type { APIRoute } from 'astro';

interface Answer {
  route: string;
}

const { ORIGIN } = process.env;

export const GET: APIRoute = async () => {
  const first: Answer = await (await fetch(`${ORIGIN}/json?call=first`)).json(); // first
  const second: Answer = await (await fetch(`${ORIGIN}/json?call=second`)).json(); // second
  return Response.json({ first, second }, { headers: { 'x-app': 'shop' } });
};
