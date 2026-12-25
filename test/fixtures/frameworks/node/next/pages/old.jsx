const { ORIGIN } = process.env;

export async function getServerSideProps({ res }) {
  const first = await fetch(`${ORIGIN}/json?call=first`); // first
  const second = await fetch(`${ORIGIN}/json?call=second`); // second
  res.setHeader('x-app', 'shop');
  return { props: { shop: JSON.stringify({ first: await first.json(), second: await second.json() }) } };
}

export default function Page({ shop }) {
  return <pre id="shop">{shop}</pre>;
}
