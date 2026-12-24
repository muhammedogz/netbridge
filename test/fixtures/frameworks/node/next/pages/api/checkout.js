import axios from 'axios';

const { ORIGIN } = process.env;

export default async function handler(_req, res) {
  const first = await fetch(`${ORIGIN}/json?call=first`); // first
  const { data: second } = await axios.get(`${ORIGIN}/json?call=second`); // second
  res.setHeader('x-app', 'shop');
  res.json({ first: await first.json(), second });
}
