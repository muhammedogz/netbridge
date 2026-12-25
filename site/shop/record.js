/**
 * Records what the demo on the site plays (../traffic.json): starts the shop with the netbridge of this
 * checkout, uses it once, and keeps what was captured. Run `pnpm build` first, then `node site/shop/record.js`.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { backends } from './backends.js';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const UI = 4870;
const SHOP = 4871;
const BACKENDS = 4872;
const VISITS = ['GET /products', 'GET /products/42', 'POST /api/orders', 'GET /cart', 'GET /api/orders', 'GET /api/ask', 'GET /api/stock'];
const BROWSER = { accept: 'text/html,application/json', 'accept-language': 'en', 'user-agent': 'Mozilla/5.0' };

backends.listen(BACKENDS);
const shop = spawn(process.execPath, [at('../../dist/cli.js'), '--port', UI, 'node', 'server.js'], {
  cwd: at('.'),
  env: { ...process.env, PORT: SHOP, BACKENDS },
  stdio: ['ignore', 'pipe', 'inherit'],
});
for await (const text of shop.stdout) if (String(text).includes('ready')) break;

async function use(visits) {
  for (const visit of visits) {
    const [method, path] = visit.split(' ');
    await (await fetch(`http://localhost:${SHOP}${path}`, { method, headers: BROWSER })).text();
    await wait(150);
  }
}
const ask = async (path, init) => (await fetch(`http://localhost:${UI}${path}`, init)).text();
// Twice: the first calls of a process take longer than the ones after them.
await use(VISITS);
await ask('/api/clear', { method: 'POST' });
await use(VISITS);
const requests = await ask('/api/requests');
shop.kill('SIGINT');
await once(shop, 'exit');
backends.close();

/** Readable ids, for links into the demo: `products-42`, `v1-orders`, and `v1-orders-2` for the next one. */
const ids = new Map();
const taken = new Set();
for (const { id, url } of JSON.parse(requests)) {
  const name = new URL(url).pathname.slice(1).replaceAll('/', '-');
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name}-${n}`;
  taken.add(free);
  ids.set(id, free);
}

// Without what is only true of this machine: its ports, processes and folders.
const clean = (json) => json.replaceAll(`:${BACKENDS}`, '').replaceAll(`localhost:${SHOP}`, 'localhost:3000');
const entries = JSON.parse(clean(requests)).map((entry) => ({
  ...entry,
  id: ids.get(entry.id),
  ...(entry.parentId && { parentId: ids.get(entry.parentId) }),
  pid: 4242,
}));
const lines = entries.map((entry) => JSON.stringify(entry)).join(',\n');
fs.writeFileSync(at('../traffic.json'), `{"config":${JSON.stringify({ exclude: [], startedAt: 1, cwd: '/home/ada/shop' })},"entries":[\n${lines}\n]}\n`);
console.log(entries.map((e) => `${e.id}  ${e.status ?? e.error}  ${e.durationMs} ms  ${e.parentId ? `for ${e.parentId}` : ''}`).join('\n'));
