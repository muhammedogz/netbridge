// Calls over HTTP/2 that end in every way there is, made to http2-origin.mjs,
// each with ?case=<name>. Prints what the app saw of them as one line of JSON.
import http2 from 'node:http2';

const { NGHTTP2_CANCEL } = http2.constants;
const connect = (to) => http2.connect(to).on('error', () => {});
const session = connect(process.env.TARGET_ORIGIN);

/** Make a call; resolves with what came back once it is over. `act` may do more with the stream. */
function ask(name, path, { on = session, headers = {}, options, body = [], read = true, act } = {}) {
  return new Promise((resolve) => {
    const stream = on.request({ ':path': `${path}?case=${name}`, ...headers }, options);
    const seen = { text: '' };
    const over = () => resolve(seen);
    // Bun 1.2 doesn't tell that a stream without an answer is closed.
    if (name === 'left') setTimeout(over, 400);
    stream.on('response', (answer) => (seen.status = answer[':status']));
    stream.on('trailers', (trailers) => (seen.trailers = { ...trailers }));
    stream.on('error', (err) => (seen.error = err.code ?? err.name));
    stream.on('close', over);
    if (read) stream.on('data', (piece) => (seen.text += piece));
    // Without a reader it stays open.
    else stream.on('response', () => setTimeout(over, 200));
    for (const piece of body) stream.write(piece);
    if (!stream.writableEnded) stream.end();
    act?.(stream);
  });
}

/** Let go of a call once some of the body is there. */
const inTheBody = (letGo) => (stream) => stream.once('data', () => letGo(stream));
const post = { ':method': 'POST', 'content-type': 'text/plain' };
const aborting = new AbortController();

const cases = {
  get: () => ask('get', '/json'),
  head: () => ask('head', '/json', { headers: { ':method': 'HEAD' } }),
  post: () => ask('post', '/echo', { headers: { ...post, 'X-Id': '7', authorization: 'Bearer secret' }, body: ['one ', 'two'] }),
  gzip: async () => (await ask('gzip', '/gzip')).status,
  trailers: () => ask('trailers', '/trailers'),
  empty: () => ask('empty', '/empty'),
  drip: () => ask('drip', '/drip'),
  unread: () => ask('unread', '/json', { read: false }),
  half: () => ask('half', '/half'),
  // Whether an error comes when the connection goes is a matter of luck on Bun 1.5.
  torn: async () => (await ask('torn', '/torn', { on: connect(process.env.TARGET_ORIGIN) })).text,
  gone: async () => (await ask('gone', '/gone', { on: connect(process.env.TARGET_ORIGIN) })).text,
  refused: () => ask('refused', '/refused'),
  nobody: () => ask('nobody', '/json', { on: connect('http://127.0.0.1:1') }),
  left: () => ask('left', '/hang', { act: (stream) => setTimeout(() => stream.close(NGHTTP2_CANCEL), 200) }),
  closed: () => ask('closed', '/drip', { act: inTheBody((stream) => stream.close(NGHTTP2_CANCEL)) }),
  destroyed: () => ask('destroyed', '/drip', { act: inTheBody((stream) => stream.destroy()) }),
  aborted: () => ask('aborted', '/drip', { options: { signal: aborting.signal }, act: inTheBody(() => aborting.abort()) }),
  async together() {
    const all = ['a', 'b', 'c'].map((name) => ask(`together-${name}`, '/echo', { headers: post, body: [name.repeat(3)] }));
    return (await Promise.all(all)).map((answer) => answer.text);
  },
};

const seen = {};
for (const [name, run] of Object.entries(cases)) seen[name] = await run();
console.log(`[http2] ${JSON.stringify(seen)}`);
session.request({ ':path': '/hang?case=open' }).on('error', () => {}).end();
setTimeout(() => process.exit(), 300);
