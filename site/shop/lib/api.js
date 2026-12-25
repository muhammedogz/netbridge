import dns from 'node:dns';

// Every *.shop.test host is backends.js, on this machine.
const { lookup } = dns;
dns.lookup = (host, options, done) => lookup(host.endsWith('.shop.test') ? '127.0.0.1' : host, options, done);

export async function api(url, init) {
  const { host, pathname, search } = new URL(`http://${url}`);
  const res = await fetch(`http://${host}:${process.env.BACKENDS}${pathname}${search}`, init);
  return res.text();
}

export const post = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
