/**
 * What the UI hands out: snippets, Markdown, JSON, the AI prompt and the
 * export files (ui-src/src/lib.ts). Pasted elsewhere, they have to work.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { loadUi } from './ui-module.mjs';

const {
  exportFile,
  fmtBytes,
  fmtMs,
  fmtWaited,
  formatRequestCurl,
  formatRequestFetch,
  formatRequestGrpcurl,
  formatRequestJSON,
  formatRequestMarkdown,
  formatRequestPrompt,
  formatRequestPython,
  headersText,
  isGrpcCall,
  parseHeadersText,
  pathOf,
  placeParts,
} = loadUi('lib.ts');
const { isFailed } = loadUi('filter.ts');
const { parseSse, streamedText } = loadUi('components/Stream.tsx');

const entry = (over = {}) => ({
  id: '1-a',
  seq: 1,
  state: 'done',
  ts: 1_700_000_000_250,
  pid: 7,
  source: 'fetch',
  method: 'GET',
  url: 'https://api.test/items?q=1',
  status: 200,
  statusText: 'OK',
  durationMs: 250,
  ttfbMs: 100,
  reqHeaders: { accept: '*/*' },
  resHeaders: { 'content-type': 'application/json' },
  resBody: '{"id":9007199254740993}',
  resBodyEncoding: 'utf8',
  ...over,
});
const post = (over = {}) =>
  entry({
    method: 'POST',
    reqHeaders: { 'content-type': 'application/json', 'content-length': '20', host: 'api.test', connection: 'keep-alive' },
    reqBody: `{"name":"O'Brien $x"}`,
    reqBodyEncoding: 'utf8',
    ...over,
  });

const stack = [{ file: 'lib/api.ts', line: 6, column: 21, name: 'getJson' }, { file: 'app/page.tsx', line: 12, column: 9 }];
const cached = { source: 'cache', cache: 'hit', cacheReason: 'revalidate: 60' };

/** The arguments a shell makes of a command line. */
const shellArgs = (command) =>
  spawnSync('sh', ['-c', `curl() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${command}`], { encoding: 'utf8' })
    .stdout.split('\0')
    .slice(0, -1);
/** What a snippet passes to fetch. */
const fetchArgs = (code) => {
  let args;
  new Function('fetch', `return (async () => { ${code}\n })()`)((...given) => (args = given));
  return args;
};

describe('copy as cURL', { skip: process.platform === 'win32' }, () => {
  it('sends the same request', () => {
    assert.deepEqual(shellArgs(formatRequestCurl(post())), [
      'https://api.test/items?q=1',
      '-X',
      'POST',
      '-H',
      'content-type: application/json',
      '--data-raw',
      `{"name":"O'Brien $x"}`,
    ]);
    assert.deepEqual(shellArgs(formatRequestCurl(entry())), ['https://api.test/items?q=1', '-H', 'accept: */*']);
  });

  it('keeps curl from adding or reading in anything', () => {
    const args = (over) => shellArgs(formatRequestCurl(post(over)));
    assert.ok(args({ reqHeaders: {} }).includes('content-type:'), 'no form content-type');
    assert.ok(args({ url: 'https://api.test/x?ids[]=1' }).includes('--globoff'));
    assert.ok(args({ reqHeaders: { 'accept-encoding': 'br' } }).includes('--compressed'));
    assert.ok(args({ reqHeaders: { 'x-empty': '' } }).includes('x-empty;'));
    assert.ok(args({ reqBody: undefined, reqHeaders: {} }).includes('content-length: 0'));
    assert.deepEqual(args({ method: 'HEAD', reqBody: undefined, reqHeaders: {} }), ['https://api.test/items?q=1', '--head']);
  });

  it('lets nothing in a request be read by the shell, not even its method', () => {
    // All of these are valid methods, and some servers pass any on. This one would have curl's output run.
    for (const method of ['GET|$SHELL&', 'A`id`', "A'B", 'A*', '~A', 'M-SEARCH']) {
      const command = formatRequestCurl(entry({ method, reqHeaders: { 'x-a': '$(id) `id`' }, url: "http://127.0.0.1/$(id)'`id`" }));
      assert.deepEqual(shellArgs(command), ["http://127.0.0.1/$(id)'`id`", '-X', method, '-H', 'x-a: $(id) `id`', '-H', 'content-length: 0'], method);
    }
    assert.match(formatRequestCurl(post()), / -X POST /, 'and quotes no more than it has to');
  });

  it('says what the command leaves out', () => {
    assert.match(formatRequestCurl(post({ reqHeaders: { authorization: '«redacted»' } })), /\n# put the real values in place of «redacted»$/);
    assert.match(formatRequestCurl(post({ reqBodyTruncated: true, reqBodySize: 4096 })), /\n# body truncated at capture: first 21 B of 4\.0 KB$/);
    const binary = formatRequestCurl(post({ reqBody: 'AAEC', reqBodyEncoding: 'base64' }));
    assert.match(binary, /\n# binary body omitted \(3 B\)/);
    assert.ok(!shellArgs(binary).includes('content-length: 0'));
  });
});

/** A gRPC call as netbridge has it from grpc-js, and one that other clients made: protobuf, { 1: 'Shoe' }. */
const rpc = (over = {}) =>
  entry({
    source: 'grpc',
    method: 'POST',
    url: 'http://127.0.0.1:50051/shop.v1.Shop/GetProduct',
    grpc: { code: 5, message: 'no such product' },
    reqHeaders: { 'content-type': 'application/grpc', te: 'trailers', 'grpc-timeout': '1S', authorization: '«redacted»', 'x-shop': "Jo's" },
    reqBody: '{"id":"7"}',
    reqBodyEncoding: 'utf8',
    resHeaders: { 'content-type': 'application/grpc' },
    resBody: undefined,
    resTrailers: { 'grpc-status': '5', 'x-reason': 'sold out' },
    ...over,
  });
const onWire = (over) => rpc({ source: 'http2', reqBody: 'AAAAAAYKBFNob2U=', reqBodyEncoding: 'base64', ...over });

describe('copy a call over HTTP/2 or gRPC', () => {
  it('as cURL: speaks HTTP/2 as well', () => {
    const flags = (over) => formatRequestCurl(entry(over)).match(/--http2\S*/)?.[0];
    assert.deepEqual([flags(), flags({ source: 'http2' })], [undefined, '--http2']);
    assert.equal(flags({ source: 'http2', url: 'http://127.0.0.1:8080/' }), '--http2-prior-knowledge');
    assert.equal(flags({ source: 'replay', http2: true, url: 'http://127.0.0.1:8080/' }), '--http2-prior-knowledge');
  });

  it('over a Unix socket: names it the way each tool wants it', () => {
    const curl = formatRequestCurl(entry({ url: "http://unix:/run/Jo's app.sock:/containers/json?all=1", reqHeaders: {} }));
    assert.deepEqual(shellArgs(curl), ['http://localhost/containers/json?all=1', '--unix-socket', "/run/Jo's app.sock"]);
    assert.match(formatRequestGrpcurl(rpc({ url: 'http://unix:/run/shop.sock:/a.B/C' })), / -unix \\\n.* {2}\/run\/shop\.sock a\.B\/C\n/s);
  });

  it('as grpcurl: the method, the metadata of the app and the messages', () => {
    assert.deepEqual([rpc(), onWire(), entry()].map(isGrpcCall), [true, true, false]);
    const [command, ...notes] = formatRequestGrpcurl(rpc()).split(/\n(?=#)/);
    assert.deepEqual(command.split(' \\\n  '), [
      'grpcurl',
      '-plaintext',
      "-H 'authorization: «redacted»'",
      "-H 'x-shop: Jo'\\''s'",
      `-d '{"id":"7"}'`,
      '127.0.0.1:50051 shop.v1.Shop/GetProduct',
    ]);
    assert.match(notes.join('\n'), /-proto <file>\.proto\n# put the real values in place of «redacted»$/);
    const stream = formatRequestGrpcurl(rpc({ url: 'https://api.test/a.B/C', reqBody: '[{"id":1},{"id":2}]' }));
    assert.match(stream, /-d '\{"id":1\}\n\{"id":2\}' \\\n {2}api\.test:443 a\.B\/C\n/);
    assert.match(formatRequestGrpcurl(onWire()), /-d '\{"1":"Shoe"\}'.*# put the names of the fields in place of their numbers/s);
    const odd = formatRequestGrpcurl(rpc({ url: "http://127.0.0.1:50051/a;id;'$(id)'/C" }));
    assert.match(odd, /\n {2}127\.0\.0\.1:50051 'a;id;'\\''\$\(id\)'\\''\/C'\n/);
  });

  it('as Markdown, JSON and a prompt: how it ended and what was in it', () => {
    const md = formatRequestMarkdown(rpc(), true);
    assert.match(md, /^POST \S+\/GetProduct\n\*\*NOT_FOUND: no such product\*\* · 250 ms · grpc\n/);
    assert.match(md, /### Response trailers\n```\ngrpc-status: 5\nx-reason: sold out\n```/);
    assert.match(formatRequestMarkdown(onWire(), false), /### Request body _\(the numbers are those of the fields .*\)_\n```json\n\{\n {2}"1": "Shoe"\n\}/);
    const nobody = rpc({ state: 'error', status: undefined, grpc: { code: 14, message: 'no connection' }, error: 'no connection' });
    assert.match(formatRequestMarkdown(nobody, false), /^POST .*\n\*\*UNAVAILABLE: no connection\*\*/);
    const json = JSON.parse(formatRequestJSON(onWire(), true));
    assert.deepEqual([json.grpc, json.request.body, json.response.trailers['x-reason']], [{ code: 'NOT_FOUND', message: 'no such product' }, { 1: 'Shoe' }, 'sold out']);
    const task = (r) => formatRequestPrompt(r).split('## Your task\n\n')[1];
    assert.match(task(rpc()), /ended with NOT_FOUND: no such product.*the request is wrong/);
    assert.match(task(rpc({ grpc: { code: 13 } })), /ended with INTERNAL\..*the server/);
    assert.match(task(nobody), /network level.*gRPC calls UNAVAILABLE.*no connection/);
    assert.match(task(rpc({ grpc: { code: 0 } })), /This request succeeded/);
  });
});

describe('copy as fetch and Python', () => {
  it('fetch: sends the same request', () => {
    assert.deepEqual(fetchArgs(formatRequestFetch(post())), [
      'https://api.test/items?q=1',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: `{"name":"O'Brien $x"}` },
    ]);
    assert.deepEqual(fetchArgs(formatRequestFetch(entry({ reqHeaders: {} }))), ['https://api.test/items?q=1']);
  });

  it('fetch: leaves out a body it would refuse', () => {
    const code = formatRequestFetch(entry({ reqBody: '{"query":{}}', reqBodyEncoding: 'utf8' }));
    assert.equal(fetchArgs(code)[1].body, undefined);
    assert.match(code, /\/\/ fetch refuses a body on GET; the captured one is left out: "\{\\"query\\":\{\}\}"/);
    // To JavaScript this character ends a line, and with it the comment.
    assert.equal(fetchArgs(formatRequestFetch(entry({ reqBody: 'a\u2028b', reqBodyEncoding: 'utf8' })))[1].body, undefined);
  });

  it('declare the charset they send, which is UTF-8 whatever the original was in', () => {
    const turkish = post({ reqHeaders: { 'content-type': 'text/plain; charset=iso-8859-9' }, reqBody: 'Şükrü', reqBodyCharset: 'iso-8859-9' });
    assert.deepEqual(fetchArgs(formatRequestFetch(turkish))[1], {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: 'Şükrü',
    });
    assert.match(formatRequestPython(turkish), /text\/plain; charset=utf-8/);
    if (process.platform !== 'win32') assert.ok(shellArgs(formatRequestCurl(turkish)).includes('content-type: text/plain; charset=utf-8'));
  });

  it('Python: encodes what Latin-1 has no room for', () => {
    assert.match(formatRequestPython(post()), /data="\{\\"name\\":\\"O'Brien \$x\\"\}"\)/);
    assert.match(formatRequestPython(post({ reqBody: 'ş' })), /data="ş"\.encode\("utf-8"\)\)/);
  });
});

describe('copy as Markdown and JSON', () => {
  it('Markdown: bodies are readable, exact, and stay in their fences', () => {
    const md = formatRequestMarkdown(post({ resHeaders: {}, resBody: 'a ``` b' }), true);
    assert.match(md, /^POST https:\/\/api\.test\/items\?q=1\n\*\*200 OK\*\* · 250 ms · fetch\n/);
    assert.match(md, /### Request body\n```json\n\{\n {2}"name": "O'Brien \$x"\n\}\n```\n/);
    assert.match(md, /### Response body\n````\na ``` b\n````\n/);
    assert.match(formatRequestMarkdown(entry(), false), /"id": 9007199254740993/);
  });

  it('Markdown: says how the call went', () => {
    const head = (over) => formatRequestMarkdown(entry(over), false).split('\n').slice(1, 3).join('\n');
    assert.match(head({ state: 'error', error: 'aborted' }), /^\*\*200 OK\*\*, then \*\*ERROR\*\* — aborted/);
    assert.match(head({ state: 'pending', durationMs: undefined }), /^\*\*200 OK\*\* _\(body still arriving\)_/);
    assert.match(head({ state: 'pending', status: undefined, durationMs: undefined }), /^_\(pending\)_/);
    assert.match(head({ cancelled: true }), /the app stopped reading before the body ended/);
    assert.match(
      head({ hops: [{ method: 'POST', url: 'https://api.test/a', status: 302 }, { method: 'GET', url: 'https://api.test/b' }] }),
      /^↪ redirected to GET https:\/\/api\.test\/b\n/
    );
  });

  it('say where in the code the call was made, in full, and that a cache answered it, always', () => {
    const r = entry({ stack, ...cached });
    const says = 'answered by Next.js from its cache (revalidate: 60): no request went out';
    const [short, full] = [formatRequestMarkdown(r, false), formatRequestMarkdown(r, true)];
    assert.ok(short.includes(`_${says}_\n`) && full.includes(`_${says}_\n`));
    assert.match(full, /### Called from\n```\nlib\/api\.ts:6:21 {2}getJson\napp\/page\.tsx:12:9\n```\n/);
    assert.doesNotMatch(short, /Called from/);
    const [brief, all] = [false, true].map((everything) => JSON.parse(formatRequestJSON(r, everything)));
    assert.deepEqual([brief.cache, brief.stack, all.cache, all.stack], [says, undefined, says, stack]);
  });

  it('JSON: bodies are values, unless that would change them', () => {
    const out = JSON.parse(formatRequestJSON(post(), true));
    assert.deepEqual(out.request.body, { name: "O'Brien $x" });
    assert.equal(out.response.body, '{"id":9007199254740993}');
    assert.equal(out.startedAt, '2023-11-14T22:13:20.000Z');
    const binary = JSON.parse(formatRequestJSON(entry({ resBody: 'AAE=', resBodyEncoding: 'base64' }), false));
    assert.deepEqual(binary.response.body, { binary: true, base64: 'AAE=', bytes: 2 });
  });
});

describe('copy as AI prompt', () => {
  const task = (over) => formatRequestPrompt(entry(over)).split('## Your task\n\n')[1];

  it('asks about what happened', () => {
    assert.match(task({ status: 503 }), /server error \(503/);
    assert.match(task({ status: 422 }), /was rejected \(422/);
    assert.match(task({ state: 'error', status: undefined, error: 'ECONNREFUSED' }), /network level.*ECONNREFUSED/);
    assert.match(task({ state: 'error', error: 'terminated' }), /broke off: status 200/);
    assert.match(task({ state: 'pending', status: undefined }), /NO answer yet/);
    assert.match(task({ gqlErrors: ['denied'] }), /GraphQL response reports an error: `denied`/);
  });

  it("doesn't take a mock for the backend", () => {
    const answered = formatRequestPrompt(entry({ mocked: 'm1', mockAction: 'response' }));
    assert.match(answered, /mock rule \(m1\) answered it/);
    assert.match(answered, /Take the mocked outcome as given/);
    assert.match(formatRequestPrompt(entry({ mocked: 'm1', mockAction: 'delay' })), /It is the actual wire traffic/);
  });

  it("doesn't take what a cache answered for a request, and points at the code", () => {
    const hit = formatRequestPrompt(entry({ stack, ...cached }));
    assert.match(hit, /it was answered by Next\.js from its cache \(revalidate: 60\): no request went out/);
    assert.doesNotMatch(hit, /actual wire traffic/);
    assert.match(hit, /"Called from" names the lines of my code/);
    assert.match(task(cached), /safe to answer from a cache/);
    const shared = { source: 'cache', cache: 'shared' };
    assert.match(formatRequestPrompt(entry(shared)), /it was answered along with an equal call of the same render: no request/);
    assert.match(task(shared), /This request succeeded/);
    assert.doesNotMatch(formatRequestPrompt(entry()), /Called from/);
  });
});

describe('export', () => {
  const read = async (kind, ...entries) => JSON.parse(await exportFile(kind, entries, '1.2.3').text());

  it('JSON: entries as the collector has them', async () => {
    const [one, two] = await read('json', entry({ rev: 3, gql: ['query Q'], kind: 'api', size: 23 }), entry({ id: 'two' }));
    const { seq, ...asCaptured } = entry();
    assert.deepEqual(one, asCaptured);
    assert.equal(two.id, 'two');
    assert.deepEqual(await read('json'), []);
  });

  it('HAR: times add up, sizes are the real ones, and calls without an answer fit in', async () => {
    const { log } = await read(
      'har',
      post({ resBodyTruncated: true, resBodySize: 90_000 }),
      entry({ state: 'pending', status: undefined, statusText: undefined, durationMs: undefined, ttfbMs: undefined, resBody: undefined })
    );
    assert.deepEqual(log.creator, { name: 'netbridge', version: '1.2.3' });
    const [done, open] = log.entries;
    assert.equal(done.startedDateTime, '2023-11-14T22:13:20.000Z');
    assert.deepEqual(done.timings, { send: 0, wait: 100, receive: 150 });
    assert.equal(done.response.content.size, 90_000);
    assert.equal(done.request.postData.text, `{"name":"O'Brien $x"}`);
    assert.deepEqual(done.request.queryString, [{ name: 'q', value: '1' }]);
    assert.deepEqual([open.response.status, open.time, open._state], [0, 0, 'pending']);
  });

  it('HAR: has the version of HTTP, the trailers and how a gRPC call ended', async () => {
    const { log } = await read('har', rpc(), entry());
    const [call, plain] = log.entries;
    assert.deepEqual([call.request.httpVersion, call.response.status, call._grpc], ['HTTP/2.0', 200, { code: 'NOT_FOUND', message: 'no such product' }]);
    assert.deepEqual(call._trailers[1], { name: 'x-reason', value: 'sold out' });
    assert.deepEqual([plain.request.httpVersion, plain._grpc, plain._trailers], ['HTTP/1.1', undefined, undefined]);
  });

  it('HAR: has what Chrome shows as the initiator, and as coming from a cache', async () => {
    const { log } = await read('har', entry({ stack, ...cached }), entry());
    const [hit, sent] = log.entries;
    assert.deepEqual(hit._initiator, {
      type: 'script',
      stack: {
        callFrames: [
          { functionName: 'getJson', scriptId: '', url: 'lib/api.ts', lineNumber: 5, columnNumber: 20 },
          { functionName: '', scriptId: '', url: 'app/page.tsx', lineNumber: 11, columnNumber: 8 },
        ],
      },
    });
    assert.equal(hit._fromCache, 'memory');
    assert.deepEqual([sent._initiator, sent._fromCache, sent._cache], [undefined, undefined, undefined]);
  });
});

describe('small print', () => {
  it('sizes and times', () => {
    assert.deepEqual([0, 1023, 1024, 1_572_864].map(fmtBytes), ['0 B', '1023 B', '1.0 KB', '1.5 MB']);
    assert.deepEqual([-1, 9999, 10_000, 119_000, 180_000].map(fmtMs), ['0 ms', '9999 ms', '10 s', '119 s', '3 min']);
    assert.deepEqual([-5, 1999, 119_999, 150_000].map(fmtWaited), ['0 s', '1 s', '119 s', '2 min']);
  });

  it('paths, without the noise Next.js adds', () => {
    assert.equal(pathOf('http://localhost:3000/shop?page=2&_rsc=1ab2c'), '/shop?page=2');
    assert.equal(pathOf('http://localhost:3000/shop?_rsc=1ab2c'), '/shop');
    assert.equal(pathOf('http://localhost:3000/shop?_rsc=1ab2c&page=2'), '/shop?page=2');
    // The rest of the query stays as it was sent.
    assert.equal(pathOf('http://localhost:3000/shop?q=a%20b+c&_rsc=1ab2c&empty'), '/shop?q=a%20b+c&empty');
    assert.equal(pathOf('https://api.test/a%20b?q=%7B'), '/a%20b?q=%7B');
    assert.equal(pathOf('/relative'), '/relative');
  });

  it('lines of code, what tells them apart first', () => {
    const parts = (file) => placeParts({ file, line: 12, column: 5 });
    assert.deepEqual(parts('lib/user.ts'), ['user.ts:12', 'lib']);
    assert.deepEqual(parts('server.js'), ['server.js:12', '']);
    // Files that every folder has keep the last folder.
    assert.deepEqual(parts('app/products/[id]/page.tsx'), ['[id]/page.tsx:12', 'app/products']);
    assert.deepEqual(parts('app/page.tsx'), ['app/page.tsx:12', '']);
    assert.deepEqual(parts('page.tsx'), ['page.tsx:12', '']);
    assert.deepEqual(parts('shop/orders/views.py'), ['orders/views.py:12', 'shop']);
    // Of a package its name says more than the file.
    assert.deepEqual(parts('../node_modules/@scope/sdk/client.mjs'), ['@scope/sdk', 'client.mjs:12']);
    assert.deepEqual(parts('node_modules/.pnpm/sdk@1.0.0/node_modules/sdk/lib/http.js'), ['sdk', 'lib/http.js:12']);
    assert.deepEqual(parts('.venv/lib/python3.13/site-packages/openai/_base_client.py'), ['openai', '_base_client.py:12']);
  });

  it('headers survive a trip through the editor', () => {
    const headers = { accept: '*/*', 'x-url': 'http://a:1/', 'x-empty': '' };
    assert.deepEqual(parseHeadersText(headersText(headers)), headers);
    assert.deepEqual(parseHeadersText('no colon\n: no name\n\nok: 1'), { ok: '1' });
    const cookies = { 'set-cookie': ['a=1; Path=/', 'b=2'] };
    assert.equal(headersText(cookies), 'set-cookie: a=1; Path=/\nset-cookie: b=2');
    assert.deepEqual(parseHeadersText(headersText(cookies)), cookies);
  });
});

describe('the text of a stream', () => {
  const textOf = (...events) => streamedText(parseSse(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')));

  it('is put together from what each API sends', () => {
    const delta = (content, index = 0) => ({ choices: [{ index, delta: { content } }] });
    assert.equal(textOf(delta('Hel'), delta('lo'), '[DONE]'), 'Hello');
    assert.equal(textOf({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } }, { type: 'message_stop' }), 'Hi');
    assert.equal(textOf({ type: 'response.output_text.delta', delta: 'Hey' }), 'Hey');
    assert.equal(textOf({ price: 3 }, 'tick'), '');
  });

  it('keeps several answers apart', () => {
    const delta = (index, content) => ({ choices: [{ index, delta: { content } }] });
    assert.equal(textOf(delta(0, 'yes'), delta(1, 'no'), delta(0, ' sir'), delta(1, 'pe')), '[choice 0]\nyes sir\n\n[choice 1]\nnope');
  });
});

describe('a failed call', () => {
  it('errored, answered 4xx or 5xx, or reports GraphQL errors', () => {
    const failed = [
      { state: 'error', status: undefined, error: 'connect ECONNREFUSED' },
      { status: 404 },
      { status: 503 },
      { status: 200, grpc: { code: 5 } },
      { status: 200, gqlErrors: ['no such user'] },
    ];
    assert.deepEqual(failed.map((over) => isFailed(entry(over))), failed.map(() => true));
  });

  it('is not one that is redirected, still waits or was cut', () => {
    const fine = [{}, { status: 302 }, { status: 200, grpc: { code: 0 } }, { state: 'pending', status: undefined }, { cancelled: true }];
    assert.deepEqual(fine.map((over) => isFailed(entry(over))), fine.map(() => false));
  });
});
