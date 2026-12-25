/**
 * Calls that `curl` makes in scripts. A script must not notice netbridge, and
 * its calls have to be in the list. Where the agent can't be loaded, as on
 * macOS and Windows or without a C compiler, the tests are left out.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { alone, caseOf, curl, differences, library, skip, told, under } from './curl-runs.mjs';
import { startHttp2Origin } from './http2-origin.mjs';
import { FIXTURES, ROOT, sleep, startOrigin, startSlowCollector } from './helpers.mjs';

const { curlAgent } = createRequire(import.meta.url)('../dist/curl.js');
const CALLS = path.join(FIXTURES, 'shell', 'calls.sh');
const FRONT = path.join(ROOT, 'dist', 'bin', 'curl');
/** One that was built without TLS or HTTP/2 can't be asked for them. */
const features = curl ? spawnSync(curl, ['--version'], { encoding: 'utf8' }).stdout : '';
const scheme = /\bSSL\b/.test(features) ? 'https' : 'http';
const hasBash = fs.existsSync('/bin/bash');

describe('curl in a script', { skip, concurrency: 3 }, () => {
  let origin;
  let dir;
  let env;
  before(async () => {
    assert.ok(library, 'the agent has to work here');
    origin = await startOrigin();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-shell-'));
    env = { ORIGIN: origin.url };
  });
  after(async () => {
    await origin?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  const write = (name, text) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o755 });
    return file;
  };
  /** The variables of a script that runs under a collector of ours. */
  const withCollector = (port, more) => ({
    ...env, PATH: `${FRONT}:${process.env.PATH}`, NETBRIDGE_PORT: String(port), NETBRIDGE_TOKEN: 'x', NETBRIDGE_CURL: curl, NETBRIDGE_CURL_LIBRARY: library, ...more,
  });

  describe('that makes calls in many ways', () => {
    let plain;
    let run;
    before(async () => {
      [plain, run] = await Promise.all([alone([CALLS], { env }), under([CALLS], { env })]);
    });
    /** Without what is different each time. */
    const same = (text) => text.replace(/after \d+ m(illi)?s(econds)?/g, 'after').replace(/^\.+\d*[\d:]+ GMT\n/gm, '').replace(/with \d+ bytes/g, 'with');

    it('sees nothing of netbridge', () => {
      assert.equal(same(run.stdout), same(plain.stdout));
      assert.equal(same(run.stderr), same(plain.stderr));
      assert.deepEqual([run.ended, plain.ended], ['exit code 4', 'exit code 4']);
      assert.match(run.stdout, /\n\[\]\n$/, 'LD_PRELOAD of the script');
    });

    it('has each call in the list', () => {
      const JSON_ = 'GET /json > 200 {"route":"json","ok":true}';
      const GZIP = 'GET /gzip > 200 {"route":"gzip","compressed":true}';
      assert.deepEqual(differences(run.calls, {
        get: [JSON_],
        post: ['POST /echo {"a":1} > 200 {"echoed":"{\\"a\\":1}"}'],
        headers: ['GET /terse > 200 {"route":"terse"}'],
        head: ['HEAD /json > 200'],
        gzip: [GZIP],
        packed: [GZIP],
        // Newer versions of libcurl don't tell of the body if they follow a redirect.
        moved: [/^GET \/moved > 302( it is somewhere else)?$/, JSON_],
        missing: [/^GET \/nowhere > 404 curl: \(22\) /],
        private: [/^GET \/private > 401/, 'GET /private > 200 {"route":"private"}'],
        stdin: ['PUT /echo from stdin\n > 200 {"echoed":"from stdin\\n"}'],
        form: [/^POST \/echo -+[\s\S]*name="a"[\s\S]* > 200 /],
        two: [JSON_, 'POST /echo x=1 > 200 {"echoed":"x=1"}'],
        together: [JSON_, JSON_],
        part: ['GET /big > 200 b cancelled'],
        slow: [/^GET \/slow > 200 x curl: \(28\) Operation timed out /],
        refused: [/^GET \/ > curl: \(7\) Failed to connect /],
        boom: ['GET /boom > curl: (52) Empty reply from server'],
        verbose: [JSON_],
        trace: [JSON_],
        locale: [JSON_],
      }), { missing: [], others: [] });
      const [call] = run.calls.filter((one) => caseOf(one) === 'headers');
      assert.equal(call.reqHeaders['x-own'], '1');
      assert.equal(call.resHeaders['content-type'], 'application/json');
      const secret = run.calls.filter((one) => caseOf(one) === 'private').at(-1);
      assert.ok(!JSON.stringify(secret).includes(Buffer.from('me:secret').toString('base64')));
    });

    it('has the line that each call was made from', () => {
      const lines = fs.readFileSync(CALLS, 'utf8').split('\n');
      for (const call of run.calls) {
        const [{ file, line }] = call.stack;
        assert.equal(file, 'test/fixtures/shell/calls.sh');
        const text = lines.slice(line - 1, line + 3).join('\n');
        assert.ok(lines[line - 1].includes('curl') && text.includes(`case=${caseOf(call)}`), `${call.url} is from line ${line}`);
      }
    });
  });

  it('is covered in what runs scripts', async () => {
    const url = (name) => `$ORIGIN/json?case=${name}`;
    write('package.json', JSON.stringify({ scripts: { a: `curl -s "${url('npm')}"` } }));
    write('Makefile', `a:\n\t@curl -s "$$ORIGIN/json?case=make"\n`);
    write('app.mjs', `import { spawn } from 'child_process';\nspawn('curl', ['-s', process.env.ORIGIN + '/json?case=node'], { stdio: 'inherit' });\n`);
    const commands = {
      npm: ['npm', 'run', '--silent', 'a'],
      node: [process.execPath, 'app.mjs'],
      sh: ['sh', '-c', `cd / && curl -s "${url('sh')}"`],
      itself: ['curl', '-s', `${origin.url}/json?case=itself`],
      by_path: [curl, '-s', `${origin.url}/json?case=by_path`],
    };
    if (spawnSync('make', ['--version']).status === 0) commands.make = ['make', '-s', 'a'];
    for (const [name, command] of Object.entries(commands)) {
      const { stdout, stderr, calls } = await under(command, { env, cwd: dir });
      assert.deepEqual([stdout, stderr], ['{"route":"json","ok":true}', ''], name);
      assert.deepEqual(calls.map((call) => `${caseOf(call)} ${told(call)}`), [`${name} GET /json > 200 {"route":"json","ok":true}`]);
      // A command has no script. netbridge itself would be the next file above it.
      if (['sh', 'itself', 'by_path'].includes(name)) assert.deepEqual(calls[0].stack ?? [], [], name);
    }
  });

  it('finds the script after it went elsewhere', { skip: !hasBash && 'no bash' }, async () => {
    write('sub/deploy.sh', 'cd /\ncurl -s $ORIGIN/json?one\nfor i in 1; do\n  timeout 5 curl -s "$ORIGIN/json?$i"\ndone\nfor i in a; do curl -s $ORIGIN/terse; curl -s $ORIGIN/terse; done\n');
    const { calls } = await under(['bash', 'sub/deploy.sh'], { env, cwd: dir });
    assert.deepEqual(calls.map(({ stack }) => stack), [2, 4, 6, 6].map((line) => [{ file: 'sub/deploy.sh', line }]));
  });

  it('gets the answers that mock rules have', async () => {
    const rules = [
      { id: 'an swer', url: '*/answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: 'mocked' } },
      { id: 'nowhere', url: `${scheme}://nowhere.test/*`, method: 'POST', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
      { id: 'refuse', url: '*/refuse*', fail: 'nobody "there"' },
      { id: 'late', url: '*/echo?a=late*', delayMs: 1000 },
    ];
    const mocks = write('mocks.json', JSON.stringify(rules));
    const script = write('mocks.sh', `
WAY='-sS -w [%{url_effective}|%{http_code}|%{redirect_url}]'
curl $WAY "$ORIGIN/answer"; echo " $?"
curl $WAY --proto =${scheme} ${/HTTP2/.test(features) ? '--http2-prior-knowledge' : ''} --request-target /x --connect-to ::127.0.0.1:9 -d sent ${scheme}://nowhere.test/a?b; echo " $?"
curl $WAY "$ORIGIN/refuse"; echo " $?"
curl $WAY "$ORIGIN/echo?a=late" -d sent; echo " $?"
curl $WAY -i -m 0.4 "$ORIGIN/echo?a=late" -d sent; echo " $?"
curl $WAY "$ORIGIN/answer" "$ORIGIN/echo" -d both; echo " $?"
`);
    const { stdout, stderr, calls } = await under(['sh', script], { env, options: ['--mocks', mocks] });
    const O = origin.url;
    assert.equal(stdout, [
      `mocked[${O}/answer|418|] 0`,
      `here[${scheme}://nowhere.test/a?b|200|] 0`,
      `[${O}/refuse|000|] 7`,
      `{"echoed":"sent"}[${O}/echo?a=late|200|] 0`,
      `[${O}/echo?a=late|000|] 28`,
      `mocked[${O}/answer|418|]{"echoed":"both"}[${O}/echo|200|] 0`,
      '',
    ].join('\n'));
    assert.equal(stderr, `curl: (7) Failed to connect to ${O.slice(7)}: nobody "there"\ncurl: (28) Operation timed out after 400 milliseconds with 0 bytes received\n`);
    assert.deepEqual(calls.map((call) => [call.mocked, call.mockAction, call.status, call.reqBody]), [
      ['an swer', 'response', 418, undefined],
      ['nowhere', 'response', 200, 'sent'],
      ['refuse', 'fail', undefined, undefined],
      ['late', 'delay', 200, 'sent'],
      ['late', 'delay', undefined, 'sent'],
      ['an swer', 'response', 418, 'both'],
      [undefined, undefined, 200, 'both'],
    ]);
    assert.ok(calls[3].durationMs >= 1000 && calls[4].durationMs < 1000);
    assert.equal(calls[1].reqHeaders.host, 'nowhere.test');
  });

  it('says of a mocked call what it would of the backend', async () => {
    const mocks = write('verbose.json', JSON.stringify([{ id: 'a', url: '*/answer*', response: { status: 200, headers: {}, body: 'mocked' } }, { id: 'b', url: '*/who', response: { status: 401, headers: { 'www-authenticate': 'Basic realm="a"' }, body: '' } }]));
    const script = 'curl -sv http://api.test/answer?x=1; curl -sv --anyauth -u a:b http://api.test/who; curl -s --trace-ascii - http://api.test/answer; curl -s --trace - http://api.test/answer';
    const { stdout, stderr } = await under(['sh', '-c', script], { env, options: ['--mocks', mocks] });
    assert.match(stdout, /^mocked/);
    assert.match(stderr, /^> GET \/answer\?x=1 HTTP\/1\.1\r?\n(> )?Host: api\.test\r?$/m);
    assert.match(stderr, /^> GET \/who HTTP\/1\.1/m);
    assert.match(stdout, /: GET \/answer HTTP\/1\.1\n.*: Host: api\.test\n/);
    assert.doesNotMatch(stdout + stderr, /token|__mock/);
  });

  it('leaves what curl writes about itself as it is', async () => {
    const script = write('writes.sh', `
cd "$1"
curl -s --libcurl code.c "$ORIGIN/json" && sed 's/curl [0-9.]*//' code.c
curl -s --trace trace "$ORIGIN/json" && grep -v 'Date\\|^0' trace | grep -c '^[<=]'
curl -s --trace-ascii ascii -d a=b "$ORIGIN/echo" && sed -n '/Send header/,/Recv header/p' ascii
curl -s -o /dev/null -w '%{http_code} %{num_connects} %{size_download} %{size_upload} %{url_effective} %{content_type} %{method} %{scheme} %{exitcode} %{errormsg}\\n' "$ORIGIN/json"
curl -sL -o /dev/null -w '%{num_redirects} %{url_effective} %{size_header} %{ssl_verify_result}\\n' "$ORIGIN/moved"
`);
    const folders = ['alone', 'with'].map((name) => path.dirname(write(`${name}/.keep`, '')));
    const { ms, ...plain } = await alone(['sh', script, folders[0]], { env });
    const { calls, ...run } = await under(['sh', script, folders[1]], { env });
    assert.match(plain.stdout, /curl_easy_perform/);
    assert.deepEqual(run, plain);
    assert.equal(calls.length, 6);
  });

  it('is loaded next to a library that the script has in LD_PRELOAD', async () => {
    const own = path.join(dir, 'own.so');
    const source = write('own.c', '#include <unistd.h>\n__attribute__((constructor)) static void at_start(void) { write(1, "[own]", 5); }\n');
    assert.equal(spawnSync('cc', ['-w', '-shared', '-fPIC', '-o', own, source], { encoding: 'utf8' }).stderr, '');
    const command = ['sh', '-c', `LD_PRELOAD=${own} curl -s "$ORIGIN/json?case=own"`];
    const { stdout, stderr, calls } = await under(command, { env });
    // curl.sh is a program too, and so is what it starts.
    assert.match(stdout, /^(\[own\])+\{"route":"json","ok":true\}$/);
    assert.equal(stderr, '');
    assert.deepEqual(calls.map(caseOf), ['own']);
  });

  it('answers calls that may only use IPv6', { skip: !/IPv6/.test(features) && 'not in this curl' }, async () => {
    const mocks = write('six.json', JSON.stringify([{ id: 'a', url: '*/answer', response: { status: 200, headers: {}, body: 'mocked' } }]));
    const { stdout, stderr } = await under(['sh', '-c', 'curl -sS -6 http://api.test/answer; curl -sS -4 http://api.test/answer'], { env, options: ['--mocks', mocks] });
    assert.deepEqual([stdout, stderr], ['mockedmocked', '']);
  });

  it('prints nothing of DNS over HTTPS', { skip: scheme === 'http' && 'no TLS in this curl' }, async () => {
    // Nobody is there, which libcurl says if it is asked to say anything.
    const command = ['sh', '-c', 'curl -s --doh-url https://127.0.0.1:9/dns http://api.test/json; echo $?'];
    const plain = await alone(command, { env });
    const { stdout, stderr } = await under(command, { env });
    assert.deepEqual([stdout, stderr], [plain.stdout, plain.stderr]);
    assert.equal(stderr, '');
  });

  it('does not search long for the line in a huge script', async () => {
    const script = write('huge.sh', `curl -s "$ORIGIN/json"\nexit\n${'curl -s $O/x; '.repeat(40_000)}\n`);
    const startedAt = Date.now();
    const { stdout, calls } = await under(['sh', script], { env });
    assert.equal(stdout, '{"route":"json","ok":true}');
    assert.ok(Date.now() - startedAt < 8000, `${Date.now() - startedAt} ms`);
    assert.equal(path.basename(calls[0].stack[0].file), 'huge.sh');
  });

  it('is not disturbed by the options of a script in bash', { skip: !hasBash && 'no bash' }, async () => {
    // Where /bin/sh is bash, it takes them from this variable.
    const command = ['bash', '--posix', path.join(FRONT, 'curl'), '-s', `${origin.url}/json`];
    const { ms, ...run } = await alone(command, { env: { ...withCollector(9, { NETBRIDGE_PORT: undefined }), SHELLOPTS: 'nounset:xtrace' } });
    assert.deepEqual(run, { stdout: '{"route":"json","ok":true}', stderr: '', ended: 'exit code 0' });
  });

  it('has calls over HTTP/2', { skip: !/HTTP2/.test(features) && 'not in this curl' }, async () => {
    const origin2 = await startHttp2Origin();
    try {
      const script = 'curl -s --http2-prior-knowledge $ORIGIN2/json; curl -s --http2-prior-knowledge -H "x-id: 7" -d ab $ORIGIN2/echo; curl -s --http2-prior-knowledge $ORIGIN2/trailers';
      const { stdout, calls } = await under(['sh', '-c', script], { env: { ORIGIN2: origin2.url } });
      assert.equal(stdout, '{"from":"origin"}["POST","7","ab"]with trailers');
      assert.deepEqual(calls.map((call) => `${told(call)} ${call.http2}`), [
        'GET /json > 200 {"from":"origin"} true', 'POST /echo ab > 201 ["POST","7","ab"] true', 'GET /trailers > 200 with trailers true',
      ]);
    } finally {
      origin2.close();
    }
  });

  it('leaves out calls to netbridge itself', async () => {
    const { stdout, calls } = await under(['sh', '-c', 'curl -s http://127.0.0.1:$NETBRIDGE_PORT/api/requests; curl -s http://localhost:$NETBRIDGE_PORT/api/requests'], { env });
    assert.deepEqual([stdout, calls], ['[][]', []]);
  });

  it('keeps files, input and signals as they are', async () => {
    const script = write('files.sh', `
exec 9>"$1/lock"
curl -s -O --output-dir "$1" -D "$1/head" "$ORIGIN/big?kb=700" 9>&9
ls "$1"; cat "$1/"big* | wc -c
echo one | { curl -s -d @- "$ORIGIN/echo"; cat; }
curl -sN "$ORIGIN/slow?times=1000" > "$1/TERM" & pid=$!
while [ ! -s "$1/TERM" ]; do sleep 0.1; done; kill -TERM $pid; wait $pid 2>/dev/null; echo $?
curl -sN "$ORIGIN/slow?times=1000" > "$1/KILL" & pid=$!
while [ ! -s "$1/KILL" ]; do sleep 0.1; done; kill -KILL $pid; wait $pid 2>/dev/null; echo $?
`);
    const runs = ['plain', 'nb'].map((name) => write(`${name}/.keep`, '')).map(path.dirname);
    const plain = await alone(['sh', script, runs[0]], { env });
    const { calls, ...run } = await under(['sh', script, runs[1]], { env });
    assert.deepEqual(run, { stdout: plain.stdout, stderr: plain.stderr, ended: plain.ended });
    assert.match(plain.stdout, /716800/);
    assert.deepEqual(calls.map((call) => call.state), ['done', 'done', 'done', 'done']);
    assert.deepEqual(calls.map((call) => call.cancelled ?? false), [false, false, true, true]);
    assert.equal(calls[0].resBodySize, 716_800);
  });

  it('runs all the same if something about netbridge is broken', async () => {
    const command = ['sh', '-c', 'curl -s $ORIGIN/json; curl -sS http://127.0.0.1:9/ 2>/dev/null; echo $?'];
    const good = { stdout: '{"route":"json","ok":true}7\n', stderr: '', ended: 'exit code 0' };
    const damages = {
      'nobody listens': {},
      'no library': { NETBRIDGE_CURL_LIBRARY: path.join(dir, 'none.so') },
      'no variable for it': { NETBRIDGE_CURL_LIBRARY: undefined },
      'another curl': { NETBRIDGE_CURL: '/bin/sh' },
      'no token': { NETBRIDGE_TOKEN: undefined },
      'no port': { NETBRIDGE_PORT: undefined },
      'a port that is none': { NETBRIDGE_PORT: 'x' },
      'not the collector': { NETBRIDGE_PORT: String(origin.port) },
    };
    for (const [name, more] of Object.entries(damages)) {
      const { ms, ...run } = await alone(command, { env: withCollector(9, more) });
      assert.deepEqual(run, good, name);
      assert.ok(ms < 5000, `${name}: ${ms} ms`);
    }
  });

  it('does not wait long for a slow collector', async () => {
    const late = await startSlowCollector({ after: 700, rules: [] });
    const never = await startSlowCollector();
    try {
      const [first, second] = await Promise.all([late, never].map(({ port }) => alone(['curl', '-s', `${origin.url}/json`], { env: withCollector(port) })));
      for (const { stdout, stderr, ended } of [first, second]) assert.deepEqual([stdout, stderr, ended], ['{"route":"json","ok":true}', '', 'exit code 0']);
      assert.ok(first.ms >= 700 && first.ms < second.ms, `${first.ms} ms`);
      assert.ok(second.ms >= 1900 && second.ms < 6000, `${second.ms} ms`);
      await sleep(50);
      assert.deepEqual(late.told.map((message) => message.phase), ['start', 'response', 'body', 'end']);
      assert.deepEqual(never.told, []);
    } finally {
      late.close();
      never.close();
    }
  });
});

// On their own: these hold up the servers of the others.
describe('the agent for curl', { skip }, () => {
  let dir;
  before(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-curl-'))));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('downloads as fast as without', async () => {
    const origin = await startOrigin();
    const command = ['curl', '-s', '-o', '/dev/null', `${origin.url}/big?kb=100000`];
    const plain = await alone(command);
    const { calls } = await under(command);
    assert.equal(calls[0].resBodySize, 102_400_000);
    // With curl's own trace it takes a hundred times as long.
    assert.ok(calls[0].durationMs < plain.ms * 5 + 5000, `${calls[0].durationMs} ms, and ${plain.ms} ms without`);
    await origin.close();
  });

  it('is only loaded where it can be', () => {
    assert.equal(curlAgent('/bin/sh', process.env), undefined, 'without libcurl');
    assert.equal(curlAgent(CALLS, process.env), undefined, 'a script');
    assert.equal(curlAgent(path.join(dir, 'none'), process.env), undefined, 'not there');
    const nowhere = { ...process.env, XDG_CACHE_HOME: path.join(dir, 'cache'), PATH: dir };
    assert.equal(curlAgent(curl, nowhere), undefined, 'without a compiler');
    fs.chmodSync(path.join(dir, 'cache', 'netbridge'), 0o777);
    assert.equal(curlAgent(curl, { ...nowhere, PATH: process.env.PATH }), undefined, 'where others can write');
    fs.chmodSync(path.join(dir, 'cache', 'netbridge'), 0o700);
    const made = curlAgent(curl, { ...nowhere, PATH: process.env.PATH });
    assert.deepEqual(fs.readdirSync(path.dirname(made)), [path.basename(made)], 'nothing else stays');
  });

  it('does not keep a library that is broken', () => {
    const cache = path.join(dir, 'broken');
    const bin = path.join(dir, 'bad');
    fs.mkdirSync(bin);
    // It makes something, and says that all is well.
    fs.writeFileSync(path.join(bin, 'cc'), '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\necho not a library > "$2"\n', { mode: 0o755 });
    const good = { ...process.env, XDG_CACHE_HOME: cache };
    assert.equal(curlAgent(curl, { ...good, PATH: `${bin}:${process.env.PATH}` }), undefined);
    assert.deepEqual(fs.readdirSync(path.join(cache, 'netbridge')), []);
    const made = curlAgent(curl, good);
    assert.ok(made);
    fs.writeFileSync(made, 'broken since');
    assert.equal(curlAgent(curl, good), made);
    assert.ok(fs.statSync(made).size > 10_000);
  });

  it('does not wait long for a compiler that hangs', () => {
    const bin = path.join(dir, 'hangs');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'cc'), `#!/bin/sh\ntrap '' TERM\nexec sleep 40\n`, { mode: 0o755 });
    const startedAt = Date.now();
    assert.equal(curlAgent(curl, { ...process.env, XDG_CACHE_HOME: path.join(dir, 'hanging'), PATH: `${bin}:${process.env.PATH}` }), undefined);
    assert.ok(Date.now() - startedAt < 20_000);
  });
});
