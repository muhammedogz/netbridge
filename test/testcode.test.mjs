/**
 * "copy as MSW handler / nock" (ui-src/src/testcode.ts): the generated test
 * doubles.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { formatMswHandler, formatNock } = loadUi('testcode.ts');

const created = {
  method: 'POST',
  url: 'https://api.test/v1/orders?tenant=a&tag=x&tag=y',
  state: 'done',
  status: 201,
  reqBody: '{"qty":2}',
  resHeaders: { 'content-type': 'application/json', 'x-request-id': 'r-1', 'content-length': '16', authorization: '«redacted»' },
  resBody: '{"id":7,"qty":2}',
};

describe('MSW handler', () => {
  it('answers with the captured JSON, status and headers', () => {
    const code = formatMswHandler(created);
    assert.match(code, /http\.post\("https:\/\/api\.test\/v1\/orders", \(\) =>/);
    assert.match(code, /HttpResponse\.json\(\{ "id": 7, "qty": 2 \}, \{ status: 201, headers: \{ "x-request-id": "r-1" \} \}\)/);
    assert.match(code, /MSW matches the path only/);
    assert.doesNotMatch(code, /content-length|redacted"/);
  });

  it('fails like the network for a failed call, and sends bytes for a binary body', () => {
    assert.match(formatMswHandler({ method: 'GET', url: 'https://api.test/down', state: 'error', error: 'ECONNREFUSED' }), /HttpResponse\.error\(\)/);
    const bin = formatMswHandler({ method: 'GET', url: 'https://api.test/x.png', state: 'done', status: 200, resBody: 'AQL/', resBodyEncoding: 'base64' });
    assert.match(bin, /new HttpResponse\(Uint8Array\.from\(atob\("AQL\/"\)/);
  });
});

describe('nock', () => {
  it('matches method, path, JSON body and query, and replies like the capture', () => {
    const code = formatNock(created);
    assert.match(code, /nock\("https:\/\/api\.test"\)/);
    assert.match(code, /\.post\("\/v1\/orders", \{ "qty": 2 \}\)/);
    assert.match(code, /\.query\(\{ "tenant": "a", "tag": \[ "x", "y" \] \}\)/);
    assert.match(code, /\.reply\(201, \{ "id": 7, "qty": 2 \}, \{ "content-type": "application\/json", "x-request-id": "r-1" \}\);/);
  });

  it('takes query parameters of any name', () => {
    const code = formatNock({ ...created, url: 'https://api.test/cars?constructor=ferrari&toString=1&toString=2' });
    assert.match(code, /\.query\(\{ "constructor": "ferrari", "toString": \[ "1", "2" \] \}\)/);
  });

  it('replies with the error of a failed call', () => {
    assert.match(formatNock({ method: 'GET', url: 'https://api.test/down', state: 'error', error: 'ECONNREFUSED' }), /\.replyWithError\("ECONNREFUSED"\);/);
  });
});

describe('both', () => {
  const answer = (over) => ({ method: 'GET', url: 'https://api.test/x', state: 'done', status: 200, resHeaders: { 'content-type': 'application/json' }, ...over });

  it('leave JSON as text when a literal would change it', () => {
    const r = answer({ resBody: '{"id":9007199254740993}' });
    assert.match(formatMswHandler(r), /new HttpResponse\("\{\\"id\\":9007199254740993\}", \{ headers: \{ "content-type": "application\/json" \} \}\)/);
    assert.match(formatNock(r), /\.reply\(200, "\{\\"id\\":9007199254740993\}"/);
    // nock sends a string as it is: a JSON string has to keep its quotes.
    assert.match(formatNock(answer({ resBody: '"ok"' })), /\.reply\(200, "\\"ok\\""/);
  });

  it('match a path that MSW would read as a pattern', () => {
    const code = formatMswHandler(answer({ url: 'https://api.test/v1/models:list(a)' }));
    const pattern = /http\.get\((\/.*\/), \(\) =>/.exec(code)[1];
    const re = new Function(`return ${pattern}`)();
    assert.ok(re.test('https://api.test/v1/models:list(a)'));
    assert.ok(!re.test('https://api.test/v1/models'));
  });

  it('hang like a call that never got its answer', () => {
    const open = answer({ state: 'pending', status: undefined, resHeaders: undefined });
    assert.match(formatMswHandler(open), /^import \{ delay, http \} from 'msw';[\s\S]*delay\('infinite'\)/);
    assert.match(formatNock(open), /\.delay\(2 \*\* 31 - 1\)/);
    assert.match(formatNock(open), /no answer had come in when this was copied/);
  });
});
