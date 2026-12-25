import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

const { ORIGIN } = process.env;

interface Answer {
  route: string;
}

export const GET: RequestHandler = async ({ fetch }) => {
  const first: Answer = await (await fetch(`${ORIGIN}/json?call=first`)).json(); // first
  const second: Answer = await (await fetch(`${ORIGIN}/json?call=second`)).json(); // second
  return json({ first, second }, { headers: { 'x-app': 'shop' } });
};
