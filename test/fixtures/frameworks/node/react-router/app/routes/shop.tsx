import axios from 'axios';
import { data, useLoaderData } from 'react-router';

interface Answer {
  route: string;
}

const ORIGIN = globalThis.process?.env.ORIGIN;

export const headers = ({ loaderHeaders }: { loaderHeaders: Headers }) => loaderHeaders;

export async function loader() {
  const first: Answer = await (await fetch(`${ORIGIN}/json?call=first`)).json(); // first
  const { data: second } = await axios.get<Answer>(`${ORIGIN}/json?call=second`); // second
  return data({ first, second }, { headers: { 'x-app': 'shop' } });
}

export default function Shop() {
  return <pre id="shop">{JSON.stringify(useLoaderData<typeof loader>())}</pre>;
}
