/** What --shared hides (src/collector/mask.ts), and what it leaves alone. */
import { createRequire } from 'module';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';

const { isSecretName, maskEvent, maskText, maskUrl } = createRequire(import.meta.url)('../dist/collector/mask.js');
const R = '«redacted»';
const JWT = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.c2ln`;

describe('names', () => {
  for (const name of ['password', 'newPassword', 'access_token', 'refreshToken', 'x-api-key', 'apiKey', 'client_secret', 'user.password', 'X-Amz-Signature', 'sessionId', 'secretAccessKey', 'pin', 'code_verifier']) {
    it(`${name} is a secret`, () => assert.ok(isSecretName(name)));
  }
  for (const name of ['key', 'publicKey', 'nextPageToken', 'next_token', 'max_tokens', 'total_tokens', 'primaryKey', 'spin', 'compass', 'author', 'token_type', 'laptop', 'accessKeyId']) {
    it(`${name} is not`, () => assert.ok(!isSecretName(name)));
  }
});

describe('masked', () => {
  const cases = {
    'JSON': ['{"user":"ali","password":"p\\"w,1","n":1}', `{"user":"ali","password":"${R}","n":1}`],
    'JSON with spaces': ['{\n  "accessToken" : "abc"\n}', `{\n  "accessToken" : "${R}"\n}`],
    'a value that ends with a backslash': ['{"secret":"a\\\\","b":"c"}', `{"secret":"${R}","b":"c"}`],
    'a number': ['{"otp":123456,"a":1}', `{"otp":"${R}","a":1}`],
    'JSON that was cut off in the secret': ['{"a":1,"password":"hunt', `{"a":1,"password":"${R}`],
    'JSON in a string': ['{"body":"{\\"password\\":\\"x\\\\\\"y\\",\\"a\\":1}","b":2}', `{"body":"{\\"password\\":\\"${R}\\",\\"a\\":1}","b":2}`],
    'JSON in a string, cut inside': ['{"body":"{\\"password\\":\\"abc","b":2}', `{"body":"{\\"password\\":\\"${R}","b":2}`],
    'a form': ['user=ali&password=a%20b&x=1', `user=ali&password=${R}&x=1`],
    'a nested form': ['user[password]=abc&user%5Bpassword%5D=abc&x=1', `user[password]=${R}&user%5Bpassword%5D=${R}&x=1`],
    'multipart': ['--b\r\ncontent-disposition: form-data; name="password"\r\n\r\nab c\r\n--b\r\ncontent-disposition: form-data; name="city"\r\n\r\nBursa\r\n--b--', `--b\r\ncontent-disposition: form-data; name="password"\r\n\r\n${R}\r\n--b\r\ncontent-disposition: form-data; name="city"\r\n\r\nBursa\r\n--b--`],
    'XML': ['<u><name>ali</name><wsse:Password Type="t">abc</wsse:Password></u>', `<u><name>ali</name><wsse:Password Type="t">${R}</wsse:Password></u>`],
    'a GraphQL literal': ['{"query":"mutation { login(user: \\"ali\\", password: \\"abc\\") { id } }"}', `{"query":"mutation { login(user: \\"ali\\", password: \\"${R}\\") { id } }"}`],
    'plain text': ['failed: Authorization: Bearer abc, retry', `failed: Authorization: Bearer ${R}, retry`],
    'a connection string': ['postgres://app:s3cret@db/shop', `postgres://app:${R}@db/shop`],
    'a JWT without a name': [`{"data":"${JWT}"}`, `{"data":"${R}"}`],
    'a bearer token without a name': ['["authorization","Bearer abcdefghijklmnop1234"]', `["authorization","Bearer ${R}"]`],
  };
  for (const [name, [text, wanted]] of Object.entries(cases)) it(name, () => assert.equal(maskText(text), wanted));

  it('urls, where `key` is a secret too', () => {
    assert.equal(maskUrl('https://a.test/x?key=abc&q=1&access_token=t#top'), `https://a.test/x?key=${R}&q=1&access_token=${R}#top`);
    assert.equal(maskUrl('https://s3.test/f?X-Amz-Signature=ab12&X-Amz-Expires=60'), `https://s3.test/f?X-Amz-Signature=${R}&X-Amz-Expires=60`);
  });
});

describe('left alone', () => {
  for (const text of [
    '{"key":"home","nextPageToken":"abc","usage":{"total_tokens":12}}',
    '{"password":null,"token":true,"secret":""}',
    '{"errors":{"password":["is too short"]}}',
    'https://a.test/tokens/list?page=2&sort=key',
    '{"token_type":"bearer","expires_in":3600}',
    'if (token === other) { key => key }',
    'http://localhost:3000/a@b',
  ]) {
    it(text, () => assert.equal(maskUrl(text), text));
  }

  it('what is masked already', () => {
    const once = maskText('{"password":"x"} token=y Authorization: Bearer z');
    assert.equal(maskText(once), once);
  });
});

it('large bodies take no more than a moment', () => {
  for (const text of ['a'.repeat(2e6), '"'.repeat(5e5), '\\'.repeat(1e6), '"token":"'.repeat(1e5), 'key'.repeat(5e5), '<a '.repeat(3e5), 'name="a"\r\n'.repeat(1e5) + 'form-data', '://a:'.repeat(2e5), 'password'.repeat(2e5), `"token":"${'\\'.repeat(5e5)}`, 'eyJa.'.repeat(2e5)]) {
    const start = process.cpuUsage();
    maskText(text);
    const { user } = process.cpuUsage(start);
    assert.ok(user < 2e6, `${JSON.stringify(text.slice(0, 12))}… took ${user / 1000} ms`);
  }
});

it('an event is masked in all its parts, and the one given stays as it was', () => {
  const given = {
    id: '1',
    url: 'https://a.test/?token=x',
    hops: [{ method: 'GET', url: 'https://a.test/?token=x' }],
    error: 'no answer from https://a.test/?token=x',
    reqHeaders: { 'x-session-id': 'x', location: '/cb?access_token=x', accept: '*/*' },
    reqBody: 'password=x',
    reqBodyEncoding: 'utf8',
    resBody: Buffer.from('password').toString('base64'),
    resBodyEncoding: 'base64',
  };
  const before = structuredClone(given);
  const e = maskEvent(given);
  assert.deepEqual(given, before);
  assert.equal(e.url, `https://a.test/?token=${R}`);
  assert.equal(e.hops[0].url, `https://a.test/?token=${R}`);
  assert.equal(e.error, `no answer from https://a.test/?token=${R}`);
  assert.deepEqual(e.reqHeaders, { 'x-session-id': R, location: `/cb?access_token=${R}`, accept: '*/*' });
  assert.equal(e.reqBody, `password=${R}`);
  assert.deepEqual([e.resBody, e.resBodyTruncated, e.resBodySize], [undefined, true, 8], 'a binary body is left out');
});
