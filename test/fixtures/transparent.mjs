// Calls that are easy to get wrong for whoever sits in the middle, made to the
// origin of transparent.test.mjs. Each case returns what the app saw; all of
// it is printed as one line of JSON, which has to be the same with and without
// netbridge. Tags each call with ?case=<name>.
import http from 'node:http';
import net from 'node:net';

const origin = process.env.TARGET_ORIGIN;
const u = (route, name) => `${origin}${route}?case=${name}`;
const bytes = (text) => new TextEncoder().encode(text);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Whether the origin saw something happen; it waits a moment for it, unless it is asked about `now`. */
const originSaw = async (what, now = '') => (await fetch(`${origin}/seen?what=${encodeURIComponent(what)}&now=${now}`)).json();
/** What the origin got of an upload: its type, its length and its text. */
const upload = async (name, init) => (await fetch(u('/got', name), { method: 'POST', ...init })).json();
/** What the origin heard of a call with these arguments, or what the call fails with. */
// Up to version 1.4 Bun throws some errors right away.
const heard = async (input, init) => {
  try {
    return await (await fetch(input, init)).json();
  } catch (err) {
    return `${err.name}: ${err.message}`;
  }
};
/** A port nobody listens on. */
const closedPort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
/** What a call fails with. */
const failure = (call) => call.then(() => 'no error', (err) => err.name);

const cases = {
  // First of all: netbridge holds a process's first calls until it has its
  // mock rules, and the app goes on meanwhile.
  async 'arguments reused right after the call'() {
    const url = new URL(u('/echo', 'reused'));
    const headers = { 'x-id': '1' };
    const body = bytes('as it was');
    const call = fetch(url, { method: 'POST', headers, body });
    url.pathname = '/elsewhere';
    headers['x-id'] = '2';
    body.fill(0);
    return (await call).json();
  },

  async 'a Request in place of the options'() {
    const request = new Request('http://unused.test/', { method: 'POST', headers: { 'x-id': '3' }, body: 'forwarded' });
    return (await fetch(u('/echo', 'forwarded'), request)).json();
  },

  async 'an upload that streams'() {
    let arrived;
    let pieces = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (pieces++ === 0) return controller.enqueue(bytes('one,'));
        // The second piece goes out once the origin has the first.
        arrived = await originSaw('first piece of upload');
        controller.enqueue(bytes('two'));
        controller.close();
      },
    });
    const res = await fetch(u('/echo', 'upload'), { method: 'POST', body, duplex: 'half' });
    return [arrived, (await res.json()).body];
  },

  async 'uploads of every kind'() {
    const form = new FormData();
    form.set('name', 'Şükrü');
    form.set('photo', new Blob(['the bytes'], { type: 'image/png' }), 'me.png');
    const [type, length, sent] = await upload('form', { body: form });
    const boundary = type.split('boundary=')[1];
    const asked = new Request(u('/got', 'request'), { method: 'PUT', body: 'of a Request', headers: { 'content-type': 'text/x-own' } });
    return [
      [type.replace(boundary, ''), Number(length) === Buffer.byteLength(sent), sent.split(`--${boundary}`).length],
      /filename="me\.png"\r\nContent-Type: image\/png\r\n\r\nthe bytes\r\n/.test(sent),
      await upload('blob', { body: new Blob(['a blob'], { type: 'text/x-blob' }) }),
      await upload('params', { body: new URLSearchParams({ q: 'ü' }) }),
      await upload('bytes', { body: Buffer.from('bytes') }),
      await (await fetch(asked)).json(),
    ];
  },

  async 'arguments of every kind'() {
    const text = 'some text';
    const kinds = [
      // The url
      (at) => [` ${at}#part `],
      (at) => [new URL(`${at}#part`)],
      (at) => [at.replace('http:', 'HTTP:').replace('?', '?q=ş ü&')],
      (at) => [{ toString: () => at }],
      (at) => [at.replace('//', '//me:secret@')],
      // The options as a whole
      (at) => [at, null],
      (at) => [at, Object.create({ method: 'PUT' })],
      (at) => [at, new (class { get method() { return 'PUT'; } })()],
      (at) => [at, { cache: 'no-store', credentials: 'include', keepalive: true, redirect: 'manual', referrer: 'http://from.test/' }],
      (at) => [at, { mode: 'no-cors', headers: { 'x-a': '1', accept: 'a/b' } }],
      (at) => [at, { signal: 'none' }],
      (at) => [at, { signal: AbortSignal.abort(new Error('before it began')) }],
      // The method
      (at) => [at, { method: 'delete' }],
      (at) => [at, { method: 'PATCH' }],
      (at) => [at, { method: 'M-SEARCH' }],
      (at) => [at, { method: 'CONNECT' }],
      (at) => [at, { method: 'no such' }],
      (at) => [at, { method: undefined }],
      // The headers
      (at) => [at, { headers: { 'X-B': '1', 'x-a': ' 2 ', Accept: 'a/b', constructor: 'c' } }],
      (at) => [at, { headers: { 'X-A': '1', 'x-a': '2' } }],
      (at) => [at, { headers: [['b', '1'], ['A', '2'], ['b', '3']] }],
      (at) => [at, { headers: new Headers({ z: '1', Y: '2' }) }],
      (at) => [at, { headers: new Map([['m', '1']]) }],
      (at) => [at, { headers: Object.create({ 'x-theirs': '1' }) }],
      (at) => [at, { headers: { a: undefined, b: 5, c: ['1', '2'] } }],
      (at) => [at, { headers: null }],
      (at) => [at, { headers: [['alone']] }],
      (at) => [at, { headers: { 'no such': '1' } }],
      (at) => [at, { headers: { a: 'two\nlines' } }],
      (at) => [at, { headers: { a: 'ş' } }],
      // The body
      (at) => [at, { method: 'POST', body: text }],
      (at) => [at, { method: 'POST', body: '' }],
      (at) => [at, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }],
      (at) => [at, { method: 'POST', body: '{}', headers: new Headers({ 'content-type': 'application/json' }) }],
      (at) => [at, { method: 'POST', body: new URLSearchParams({ q: 'ü' }) }],
      (at) => [at, { method: 'POST', body: bytes(text) }],
      (at) => [at, { method: 'POST', body: bytes(text).buffer }],
      (at) => [at, { method: 'POST', body: Buffer.from(text).subarray(5) }],
      (at) => [at, { method: 'POST', body: new Blob([text], { type: 'text/x-own' }) }],
      (at) => [at, { method: 'POST', body: null }],
      (at) => [at, { method: 'POST', body: { an: 'object' } }],
      (at) => [at, { method: 'POST', body: 5 }],
      (at) => [at, { body: text }],
    ];
    const all = [];
    for (const [i, kind] of kinds.entries()) all.push(await heard(...kind(u('/heard', `kind-${i}.`))));
    return all;
  },

  async 'uploads from a stream'() {
    const stream = (...pieces) =>
      new ReadableStream({
        start(controller) {
          for (const piece of pieces) controller.enqueue(bytes(piece));
          controller.close();
        },
      });
    const inRequest = (name, ...pieces) => new Request(u('/got', name), { method: 'POST', body: stream(...pieces), duplex: 'half' });
    const source = await fetch(u('/sized', 'source'));
    await sleep(100); // Bun sends the length of a body that has arrived
    return [
      await upload('of-pieces', { body: stream('two ', 'pieces'), duplex: 'half' }),
      await upload('of-nothing', { body: stream(), duplex: 'half' }),
      await upload('of-text', { body: new Response('a text').body, duplex: 'half' }),
      await upload('of-response', { body: source.body, duplex: 'half' }),
      await (await fetch(inRequest('in-request', 'in a ', 'Request'))).json(),
      await (await fetch(inRequest('and-options', 'with ', 'options'), { headers: { 'content-type': 'text/x-own' } })).json(),
    ];
  },

  async 'an answer before the upload is over'() {
    let timer;
    let told = false;
    const body = new ReadableStream({
      start(controller) {
        timer = setInterval(() => controller.enqueue(bytes('a line\n')), 10);
      },
      cancel() {
        clearInterval(timer);
        told = true;
      },
    });
    const res = await fetch(u('/full', 'full'), { method: 'POST', body, duplex: 'half' });
    const answer = [res.status, await res.text()];
    // A source that isn't told goes on, and keeps the app from ending.
    for (let i = 0; !told && i < 50; i++) await sleep(20);
    clearInterval(timer);
    return [...answer, told];
  },

  async 'a stream sent again after a refused connection'() {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes('payload'));
        controller.close();
      },
    });
    const init = { method: 'POST', body, duplex: 'half' };
    const first = await fetch(`http://127.0.0.1:${await closedPort()}/?case=refused`, init).catch((err) => err.cause?.code ?? err.code ?? err.name);
    return [first, (await (await fetch(u('/echo', 'again'), init)).json()).body];
  },

  async 'the referrer of a Request'() {
    const request = new Request(u('/echo', 'referrer'), { referrer: 'http://from.test/page', referrerPolicy: 'unsafe-url' });
    return (await (await fetch(request)).json()).referer ?? null;
  },

  async 'an abort with a reason of its own'() {
    const reason = new Error('changed my mind');
    const caught = async (route, name, answers) => {
      const controller = new AbortController();
      const abortSoon = () => setTimeout(() => controller.abort(reason), 50);
      if (!answers) abortSoon();
      try {
        const res = await fetch(u(route, name), { signal: controller.signal });
        abortSoon(); // Bun 1.2 takes one that comes before the first piece for the end of the body
        await res.text();
      } catch (err) {
        return err === reason;
      }
    };
    return [await caught('/hang', 'mind-1', false), await caught('/drip', 'mind-2', true)];
  },

  async 'a download the app takes its time with'() {
    const res = await fetch(u('/flood', 'flood'));
    await sleep(300);
    const early = await originSaw('all of flood', 'yes');
    await res.body.cancel();
    return [early, await originSaw('end of flood'), await originSaw('all of flood', 'yes')];
  },

  async 'a body read into buffers of its own'() {
    const reader = (await fetch(u('/plain', 'byob'))).body.getReader({ mode: 'byob' });
    const read = [];
    let view = new Uint8Array(4);
    for (;;) {
      const { done, value } = await reader.read(view);
      read.push(new TextDecoder().decode(value));
      if (done) return read;
      view = new Uint8Array(value.buffer);
    }
  },

  async 'a response without a body'() {
    const res = await fetch(u('/empty', 'empty'));
    return [res.status, res.body, await res.text()];
  },

  async 'leaving a stream early'() {
    const res = await fetch(u('/drip', 'left'));
    const started = Date.now();
    for await (const _ of res.body) break;
    return [Date.now() - started < 1000, await originSaw('end of left')];
  },

  async 'aborting a stream'() {
    const controller = new AbortController();
    const res = await fetch(u('/drip', 'aborted'), { signal: controller.signal });
    await sleep(100); // by now a few pieces wait to be read
    controller.abort();
    return [await failure(res.text()), await originSaw('end of aborted')];
  },

  async 'aborting one stream after another'() {
    const ended = async (_, i) => {
      const controller = new AbortController();
      const res = await fetch(u('/drip', `aborted-${i}`), { signal: controller.signal });
      await sleep(100 + i * 5);
      controller.abort();
      await failure(res.text());
      return originSaw(`end of aborted-${i}`);
    };
    return Promise.all(Array.from({ length: 10 }, ended));
  },

  async 'a connection lost in the middle of a body'() {
    const viaFetch = await failure(fetch(u('/cut', 'cut-fetch')).then((res) => res.text()));
    const viaHttp = await new Promise((resolve) => {
      http.get(u('/cut', 'cut-http'), (res) => {
        res.on('error', (err) => resolve(err.code)).on('end', () => resolve('end')).resume();
      });
    });
    return [viaFetch, viaHttp];
  },

  async 'what a response says about itself'() {
    const res = await fetch(u('/moved', 'moved'));
    const copy = res.clone();
    const facts = (r) => [r.url, r.status, r.statusText, r.ok, r.redirected, r.type, r instanceof Response];
    return [facts(res), facts(copy), (await copy.text()) === (await res.text()), res.bodyUsed];
  },

  async 'a status outside the standard'() {
    const res = await fetch(u('/999', 'odd'));
    return [res.status, res.ok, await res.text()];
  },

  async 'calls fetch refuses'() {
    return [await failure(fetch('/refused?case=relative')), await failure(fetch(u('/echo', 'bad'), { body: 'on a GET' }))];
  },

  async 'pieces the app writes over'() {
    const res = await fetch(u('/plain', 'overwritten'));
    let size = 0;
    for await (const piece of res.body) size += piece.fill(0).length;
    const viaHttp = await new Promise((resolve, reject) => {
      const buffer = Buffer.from('first ');
      const req = http.request(u('/echo', 'one-buffer'), { method: 'POST' }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c)).on('end', () => resolve(JSON.parse(text).body));
      });
      req.on('error', reject);
      // One buffer for every piece, filled again once the last one is out.
      req.write(buffer, () => req.end(buffer.fill('second')));
    });
    return [size, viaHttp];
  },

  async 'a small body that unpacks to a lot'() {
    return new Promise((resolve, reject) => {
      http
        .get(u('/bomb', 'bomb'), (res) => {
          let size = 0;
          res.on('data', (c) => (size += c.length)).on('end', () => resolve(size < 10_000));
        })
        .on('error', reject);
    });
  },

  async 'answers that come packed'() {
    const answers = [];
    for (const route of ['/gzip', '/packed-twice', '/not-packed']) {
      const res = await fetch(u(route, route.slice(1)));
      answers.push([res.headers.get('content-encoding'), await res.text().catch((err) => err.name)]);
    }
    return answers;
  },

  async 'a dispatcher that changes the answer'() {
    // Only Node has one.
    const own = [1, 2].map((n) => globalThis[Symbol.for(`undici.globalDispatcher.${n}`)]).find(Boolean);
    if (!own) return undefined;
    const louder = (handler) => {
      const name = handler.onResponseData ? 'onResponseData' : 'onData';
      const value = function (...args) {
        return handler[name].call(this, ...args.slice(0, -1), Buffer.from(String(args.at(-1)).toUpperCase()));
      };
      return Object.create(handler, { [name]: { value } });
    };
    const dispatcher = { dispatch: (options, handler) => own.dispatch(options, louder(handler)) };
    return (await fetch(u('/plain', 'louder'), { dispatcher })).text();
  },

  async 'text in other charsets'() {
    const sizes = [];
    for (const route of ['/latin1', '/japanese']) sizes.push((await (await fetch(u(route, route.slice(1)))).arrayBuffer()).byteLength);
    return sizes;
  },

  async 'a WebSocket handshake'() {
    const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'eA==', 'sec-websocket-version': '13' };
    return new Promise((resolve, reject) => {
      const req = http.get(u('/ws', 'handshake'), { headers });
      req.on('error', reject);
      req.on('upgrade', (res, socket) => {
        socket.once('data', (data) => {
          resolve([res.statusCode, String(data)]);
          socket.destroy();
        });
        socket.write('ping');
      });
    });
  },

  async 'a call given up'() {
    return new Promise((resolve) => {
      const req = http.get(u('/hang', 'given-up'), () => resolve('answered'));
      req.on('error', (err) => resolve(err.code));
      setTimeout(() => req.destroy(), 50);
    });
  },
};

const seen = {};
const { SKIP = '' } = process.env; // names of cases, with a `|` in between
for (const [name, run] of Object.entries(cases)) {
  if (SKIP.split('|').includes(name)) continue;
  try {
    seen[name] = await run();
  } catch (err) {
    seen[name] = `threw ${err.name}: ${err.message}`;
  }
}
console.log(`[transparent] ${JSON.stringify(seen).replaceAll(origin, '').replaceAll(new URL(origin).host, '')}`);
// Node 21 keeps the connection of a stream the app left, and with it the process.
process.exit();
