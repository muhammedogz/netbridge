const { ORIGIN } = process.env;

export async function GET() {
  const first = await fetch(`${ORIGIN}/json?call=first`); // first
  const second = await fetch(`${ORIGIN}/json?call=second`); // second
  return Response.json({ first: await first.json(), second: await second.json() }, { headers: { 'x-app': 'shop' } });
}
