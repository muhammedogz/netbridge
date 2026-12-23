// A server on Bun.serve() or Deno.serve(). Its answers are easy to spoil for
// whoever sits in the middle, and have to be the same with and without
// netbridge. Many of them pass on what the origin sent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { TARGET_ORIGIN: origin, PORT: port = '0' } = process.env;
const bytes = (text) => new TextEncoder().encode(text);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const file = path.join(os.tmpdir(), `netbridge-web-server-${process.pid}.txt`);
fs.writeFileSync(file, 'from a file\n');

const stream = (pieces) =>
  new ReadableStream({
    async start(controller) {
      for (const piece of pieces) {
        controller.enqueue(bytes(piece));
        await sleep(20);
      }
      controller.close();
    },
  });

const answers = {
  '/up': () => new Response('up'),
  '/text': () => new Response('plain ü'),
  '/json': () => Response.json({ ok: true }),
  '/empty': () => new Response(null, { status: 204 }),
  '/no-body': () => new Response(null, { headers: { 'x-a': '1' } }),
  '/bytes': () => new Response(new Uint8Array([0, 1, 2, 255])),
  '/blob': () => new Response(new Blob(['<p>a blob</p>'], { type: 'text/html' })),
  '/form': () => new Response(new URLSearchParams({ q: 'ü' })),
  '/redirect': () => Response.redirect('http://elsewhere.test/', 302),
  '/teapot': () => new Response('short', { status: 418, statusText: 'Short and stout' }),
  '/cookies': () => new Response('two', { headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['x-b', '2']] }),
  '/stream': () => new Response(stream(['one,', 'two,', 'three']), { headers: { 'content-type': 'text/event-stream' } }),

  // With a call to a backend, so that netbridge records them.
  '/async': async (request) => {
    await (await fetch(`${origin}/json${new URL(request.url).search}`)).json();
    return new Response('after a call', { headers: { 'x-c': '3' } });
  },
  '/file': async () => {
    await (await fetch(`${origin}/json`)).json();
    return new Response(globalThis.Bun ? Bun.file(file) : (await Deno.open(file)).readable);
  },
  '/pass': () => fetch(`${origin}/json`),
  '/pass-cookies': () => fetch(`${origin}/cookies`),
  '/pass-status': () => fetch(`${origin}/missing`),
  '/pass-empty': () => fetch(`${origin}/empty`),
  '/pass-gzip': () => fetch(`${origin}/gzip`),
  '/pass-slow': () => fetch(`${origin}/parts`),
  '/pass-body': async () => {
    const { body, status, headers } = await fetch(`${origin}/cookies`);
    return new Response(body, { status, headers });
  },
  '/pass-init': async () => {
    const res = await fetch(`${origin}/json`);
    return new Response(res.body, res);
  },
  '/pass-copy': async () => {
    const res = await fetch(`${origin}/json`);
    await res.clone().text();
    return res;
  },
  '/pass-changed': async () => {
    const res = await fetch(`${origin}/cookies`);
    try {
      res.headers.set('x-added', '1');
      res.headers.delete('set-cookie');
    } catch {
      /* where they can't be changed */
    }
    return res;
  },
  '/pass-rewritten': async () => {
    const res = await fetch(`${origin}/page`);
    if (!globalThis.HTMLRewriter) return res;
    return new HTMLRewriter().on('h1', { element: (h1) => void h1.setInnerContent('rewritten') }).transform(res);
  },
  '/forward': (request) => fetch(new Request(`${origin}/got`, request)),
  '/forward-parts': ({ method, headers, body }) => fetch(`${origin}/got`, { method, headers, body, duplex: 'half' }),
  '/forward-stream': async ({ body }) => {
    const res = await fetch(`${origin}/got`, { method: 'POST', body, duplex: 'half' });
    // Passed on as it is, a big answer has its length on Bun if all of it was there by then.
    return new Response(await res.text());
  },
  '/forward-later': async (request) => {
    await sleep(50);
    return fetch(`${origin}/got`, { method: 'POST', body: request.body, duplex: 'half' });
  },
  '/read': async (request) => {
    const text = await request.text();
    await (await fetch(`${origin}/json`)).json();
    return Response.json([text, request.headers.get('x-id'), new URL(request.url).search]);
  },
  '/stored': async () => {
    if (globalThis.Bun) await Bun.write(file, await fetch(`${origin}/json`));
    else await Deno.writeFile(file, (await fetch(`${origin}/json`)).body);
    const stored = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, 'from a file\n');
    return new Response(stored);
  },
  '/piped': async () => {
    if (!globalThis.Bun) return new Response('only on Bun');
    const child = Bun.spawn(['cat'], { stdin: await fetch(`${origin}/json`) });
    return new Response(await new Response(child.stdout).text());
  },
  '/later': () => {
    setTimeout(() => fetch(`${origin}/plain?later`).then((res) => res.text()), 50);
    return new Response('the call comes after this');
  },
  '/rejects': async () => {
    await (await fetch(`${origin}/json`)).json();
    throw new Error('rejected');
  },
  '/throws': () => {
    throw new Error('thrown');
  },
};

const handle = (request) => (answers[new URL(request.url).pathname] ?? (() => new Response('nothing here', { status: 404 })))(request);
const onError = (err) => new Response(`error: ${err.message}`, { status: 500 });

const server = globalThis.Bun
  ? Bun.serve({
      port: Number(port),
      hostname: '127.0.0.1',
      fetch: handle,
      error: onError,
      routes: {
        '/routes/always': new Response('the same'),
        '/routes/users/:id': async (request, of) => {
          await (await fetch(`${origin}/json?user=${request.params.id}`)).json();
          return Response.json([request.params.id, of === server, request.cookies.get('session') ?? null]);
        },
        '/routes/methods': { GET: () => new Response('get'), POST: async (request) => new Response(`post ${await request.text()}`) },
      },
    })
  : Deno.serve({ port: Number(port), hostname: '127.0.0.1', onListen() {}, onError }, handle);
console.log(`[web-server] ${server.port ?? server.addr.port}`);
process.on('exit', () => fs.rmSync(file, { force: true }));
process.on('SIGTERM', () => process.exit());
