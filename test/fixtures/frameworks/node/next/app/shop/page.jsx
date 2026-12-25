import axios from 'axios';

const { ORIGIN } = process.env;
const app = 'shop';
export const dynamic = 'force-dynamic';

export default async function Page() {
  const first = await fetch(`${ORIGIN}/json?call=first`, { cache: 'no-store' }); // first
  const { data: second } = await axios.get(`${ORIGIN}/json?call=second`); // second
  return <pre id="shop" data-app={app}>{JSON.stringify({ first: await first.json(), second })}</pre>;
}
