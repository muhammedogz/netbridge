import axios from 'axios';
import type { PageServerLoad } from './$types';

const { ORIGIN } = process.env;

interface Answer {
  route: string;
}

export const load: PageServerLoad = async ({ fetch, setHeaders }) => {
  setHeaders({ 'x-app': 'shop' });
  const first: Answer = await (await fetch(`${ORIGIN}/json?call=first`)).json(); // first
  const { data: second } = await axios.get<Answer>(`${ORIGIN}/json?call=second`); // second
  return { first, second };
};
