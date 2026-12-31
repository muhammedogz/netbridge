/**
 * `--shared`, for a dev or test server that a team looks at: the UI asks for a
 * password, nothing can be changed or sent, and secrets are hidden. And that none
 * of it happens without the flag.
 */
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import { CLI, runCli, startMcp, startOrigin, waitFor } from './helpers.mjs';
import { loadUi } from './ui-module.mjs';

const require = createRequire(import.meta.url);
const { hasPassword } = require('../dist/collector/guard.js');

const PASSWORD = 'correct:hörse battery';
const basic = (password, user = 'ali') => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
const AUTH = basic(PASSWORD);

/** Posts a password, and says what it finds of netbridge's in its own environment. */
const APP = `
  await fetch(process.env.TARGET_ORIGIN + '/echo?access_token=from-url', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer from-header' },
    body: JSON.stringify({ user: 'ali', password: 'from-body', seen: process.env.NETBRIDGE_PASSWORD ?? 'nothing' }),
  }).then((r) => r.text());
  setInterval(() => {}, 1000);
`;
const command = [process.execPath, '--input-type=module', '-e', APP];

let origin;
let nb;
const get = (path, headers = AUTH, init = {}) => fetch(nb.base + path, { ...init, headers: { ...headers, ...init.headers } });
const callOf = (list) => list.find((e) => e.url.includes('/echo') && e.state === 'done');

before(async () => {
  origin = await startOrigin();
  nb = await runCli({
    args: ['--shared', '--host', '0.0.0.0'],
    command,
    env: { TARGET_ORIGIN: origin.url, NETBRIDGE_PASSWORD: PASSWORD, NETBRIDGE_REDACT: '0' },
  });
  await waitFor(async () => callOf(await (await get('/api/requests')).json()), { label: 'the call of the app' });
});

after(async () => {
  await nb?.stop();
  await origin?.close();
});

describe('the password', () => {
  for (const path of ['/', '/overlay.html', '/events', '/api/requests', '/api/requests/x', '/api/health', '/api/config', '/api/mocks', '/nothing']) {
    it(`is needed for ${path}`, async () => {
      for (const headers of [{}, basic('wrong'), basic(''), { authorization: `Bearer ${PASSWORD}` }]) {
        const res = await get(path, headers);
        assert.equal(res.status, 401);
        assert.match(res.headers.get('www-authenticate'), /^Basic realm="netbridge"/);
        assert.ok(!(await res.text()).includes('/echo'));
      }
    });
  }

  it('opens the UI and the live events', async () => {
    assert.match(await (await get('/')).text(), /<title>/);
    const events = await get('/events');
    assert.equal(events.headers.get('x-accel-buffering'), 'no');
    await events.body.cancel();
  });

  it('may have a colon in it, or be next to any user name', () => {
    assert.ok(hasPassword(basic(PASSWORD, '').authorization, PASSWORD));
    assert.ok(!hasPassword(basic('correct').authorization, PASSWORD));
    assert.ok(!hasPassword(undefined, PASSWORD));
    assert.ok(!hasPassword('Basic !!', PASSWORD));
  });

  it('does not get to the app', async () => {
    assert.match(callOf(await (await get('/api/requests')).json()).reqBody, /"seen":"nothing"/);
  });

  it('has to be there, and long enough', () => {
    for (const given of [undefined, 'short']) {
      const env = { ...process.env, NETBRIDGE_PASSWORD: given };
      if (given === undefined) delete env.NETBRIDGE_PASSWORD;
      const r = spawnSync(process.execPath, [CLI, '--port', '0', '--shared', process.execPath, '-e', 'console.log("ran")'], { encoding: 'utf8', env });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /NETBRIDGE_PASSWORD/);
      assert.equal(r.stdout, '');
    }
  });
});

describe('who has it', () => {
  it('can change and send nothing', async () => {
    const json = { 'content-type': 'application/json' };
    const attempts = [
      ['POST', '/api/clear'],
      ['POST', '/api/resend', { method: 'GET', url: `${origin.url}/json` }],
      ['POST', '/api/mocks', { url: '/json', fail: 'no' }],
      ['PUT', '/api/mocks', []],
      ['DELETE', '/api/mocks/x'],
    ];
    for (const [method, path, body] of attempts) {
      const res = await get(path, AUTH, { method, headers: json, body: body && JSON.stringify(body) });
      assert.equal(res.status, 403, `${method} ${path}`);
    }
    assert.ok(callOf(await (await get('/api/requests')).json()), 'the list is still there');
    assert.deepEqual(await (await get('/api/mocks')).json(), []);
  });

  it('does not get to add captures either', async () => {
    assert.equal((await get('/ingest', AUTH, { method: 'POST', body: '{}' })).status, 401);
  });

  it('sees no secrets, even with NETBRIDGE_REDACT=0', async () => {
    const text = await (await get('/api/requests')).text();
    for (const secret of ['from-url', 'from-header', 'from-body']) assert.ok(!text.includes(secret), secret);
    const call = callOf(JSON.parse(text));
    assert.match(call.url, /access_token=«redacted»$/);
    assert.match(call.reqBody, /"user":"ali","password":"«redacted»"/);
    assert.match(call.resBody, /\\"password\\":\\"«redacted»\\"/, 'in the answer, which has it as JSON in JSON');
  });

  it('gets no secrets from the live events', async () => {
    const reader = (await get('/events')).body.getReader();
    let text = '';
    while (!text.includes('/echo')) text += Buffer.from((await reader.read()).value).toString();
    await reader.cancel();
    assert.ok(!/from-(url|header|body)/.test(text));
  });
});

const address = Object.values(os.networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
it('--host lets other machines in, under any name', { skip: !address && 'this machine has no other address' }, async () => {
  const res = await fetch(`http://${address}:${nb.port}/api/health`, { headers: AUTH });
  assert.equal(res.status, 200);
  assert.equal((await fetch(`http://${address}:${nb.port}/api/health`)).status, 401);
});

describe('the MCP server', () => {
  const ask = async (env) => {
    const mcp = startMcp({ NETBRIDGE_PORT: String(nb.port), ...env });
    try {
      return { list: await mcp.tool('list_requests'), clear: await mcp.tool('clear_requests') };
    } finally {
      await mcp.stop();
    }
  };

  it('reads with the password, and is told that it can do no more', async () => {
    const { list, clear } = await ask({ NETBRIDGE_PASSWORD: PASSWORD });
    assert.match(list.text, /\/echo/);
    assert.ok(clear.isError);
    assert.match(clear.text, /can only be read/);
  });

  it('says what is missing without it', async () => {
    const env = { NETBRIDGE_PASSWORD: '' };
    assert.match((await ask(env)).list.text, /is shared: put its password into NETBRIDGE_PASSWORD/);
    assert.match((await ask({ NETBRIDGE_PASSWORD: 'not the right one' })).list.text, /doesn't take the password/);
  });
});

describe('the options', () => {
  const { parseArgs } = require('../dist/args.js');
  it('--host only goes with --shared, and has to include 127.0.0.1', () => {
    assert.match(parseArgs(['--host', '0.0.0.0', 'node']).error, /needs --shared/);
    assert.match(parseArgs(['--shared', '--host', '10.0.0.5', 'node']).error, /0\.0\.0\.0 or ::/);
    assert.equal(parseArgs(['--shared', '--host=::', 'node']).host, '::');
  });
  it('--overlay does not go with --shared', () => {
    assert.match(parseArgs(['--shared', '--overlay', 'node']).error, /--overlay/);
  });
});

it('the UI offers nothing that would be refused', () => {
  const { rowItems, setReadOnly } = loadUi('rowMenu.ts');
  const call = { id: '1', source: 'fetch', method: 'GET', url: 'https://a.test/x', state: 'done', status: 200 };
  const actions = () => rowItems(call, []).flat().map((i) => i.action);
  assert.ok(actions().includes('resend') && actions().includes('mock'));
  setReadOnly(true);
  try {
    assert.deepEqual(actions(), ['copy', 'agent', 'compare', 'hide', 'only', 'download']);
  } finally {
    setReadOnly(false);
  }
});

it('without --shared nothing changes: no password, and urls and bodies as they are', async () => {
  const local = await runCli({ command, env: { TARGET_ORIGIN: origin.url, NETBRIDGE_PASSWORD: PASSWORD } });
  try {
    const call = callOf(await local.waitForRequests(callOf, 'the call'));
    assert.match(call.url, /access_token=from-url$/);
    assert.match(call.reqBody, /"password":"from-body"/);
    assert.equal(call.reqHeaders.authorization, '«redacted»');
    assert.equal((await (await fetch(`${local.base}/api/config`)).json()).shared, false);
    assert.equal((await fetch(`${local.base}/api/clear`, { method: 'POST' })).status, 204);
    if (address) await assert.rejects(fetch(`http://${address}:${local.port}/api/health`), 'only on 127.0.0.1');
  } finally {
    await local.stop();
  }
});
