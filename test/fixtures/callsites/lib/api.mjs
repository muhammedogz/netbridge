// Calls made in a file of their own. A comment names the calls that go
// through a line, and how far from the call itself the line is.
import http from 'http';

const origin = process.env.TARGET_ORIGIN;

export async function getJson(name) {
  const res = await fetch(`${origin}/json?call=${name}`); // @helper:0 @method:0 @timer:0 @list:0
  return res.json();
}

export class Orders {
  async latest() {
    const orders = await getJson('method'); // @method:1
    return orders;
  }
}

export function viaHttp(name) {
  return new Promise((resolve, reject) => { // @http:1
    http.get(`${origin}/json?call=${name}`, (res) => res.resume().on('end', resolve)).on('error', reject); // @http:0
  });
}
