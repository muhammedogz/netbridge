/**
 * Programs in C that use libcurl and that netbridge starts itself. They must not
 * notice netbridge, and their calls have to be in the list. They are compiled
 * here, so without a C compiler or a libcurl the tests are left out.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { alone, caseOf, curl, differences, library, libcurlOf, skip, told, under } from './curl-runs.mjs';
import { startHttp2Origin } from './http2-origin.mjs';
import { FIXTURES, ROOT, sleep, startOrigin, startSlowCollector } from './helpers.mjs';

const { curlAgent } = createRequire(import.meta.url)('../dist/curl.js');
const JSON_ = 'GET /json > 200 {"route":"json","ok":true}';

describe('a program in C with libcurl', { skip, concurrency: 3 }, () => {
  let origin;
  let dir;
  let env;
  let cases;
  let sanitized;
  let faults;
  let slow;
  let checked;
  const compile = (name, options) => {
    const file = path.join(dir, name);
    const { status, stderr } = spawnSync('cc', ['-w', '-g', '-rdynamic', ...options, '-o', file, path.join(FIXTURES, 'c', 'cases.c'), libcurlOf(curl), '-lpthread', `-Wl,-rpath,${path.dirname(libcurlOf(curl))}`], { encoding: 'utf8' });
    assert.ok(status === 0 || options.length, stderr);
    return status === 0 ? file : undefined;
  };
  before(async () => {
    assert.ok(library, 'the agent has to work here');
    origin = await startOrigin();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-c-')));
    env = { ORIGIN: origin.url };
    cases = compile('cases', []);
    sanitized = compile('sanitized', ['-fsanitize=address']);
    const object = path.join(dir, 'agent.o');
    const agent = path.join(ROOT, 'agents', 'c', 'netbridge.c');
    const withAgent = (name) => {
      const made = spawnSync('cc', ['-w', '-std=gnu11', '-include', path.join(FIXTURES, 'c', `${name}.h`), '-c', '-o', object, agent], { encoding: 'utf8' });
      assert.equal(made.stderr, '');
      return compile(name, [object, '-ldl']);
    };
    faults = withAgent('faults');
    slow = withAgent('slow');
    checked = compile('checked', ['-w', '-std=gnu11', '-fsanitize=address,undefined', agent, '-ldl']);
  });
  after(async () => {
    await origin?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  /** The variables of a program that runs under a collector of ours. */
  const withCollector = (port, more) => ({ ...env, NETBRIDGE_PORT: String(port), NETBRIDGE_TOKEN: 'x', LD_PRELOAD: library, ...more });

  describe('that makes calls in many ways', () => {
    let plain;
    let run;
    before(async () => {
      [plain, run] = await Promise.all([alone([cases], { env }), under([cases], { env, cwd: dir })]);
    });

    it('sees nothing of netbridge', () => {
      assert.equal(run.stdout, plain.stdout);
      assert.deepEqual([run.stderr, run.ended], [plain.stderr, plain.ended]);
      assert.equal(run.ended, 'exit code 5');
      assert.match(run.stdout, /\n\[\]\n/, 'LD_PRELOAD of what it starts');
    });

    it('has each call in the list', () => {
      const echo = (method, body) => `${method} /echo ${body} > 200 {"echoed":"${body}"}`;
      assert.deepEqual(differences(run.calls, {
        get: [JSON_],
        again: [echo('POST', 'one'), echo('PATCH', 'two'), /^POST \/ > curl: \(7\) /],
        head_and_redirect: ['HEAD /json > 200', /^GET \/moved > 302/, JSON_],
        upload: [echo('PUT', 'from a function')],
        own_debug: [JSON_, JSON_, JSON_],
        stopped: ['GET /big > 200 b cancelled', /^GET \/slow > 200 x curl: \(28\) /, /^GET \/boom > curl: \(52\) /],
        several: [JSON_, /^GET \/gzip > 200 /, /^GET \/boom > curl: \(52\) /, /^GET \/slow > (200 (x )?cancelled|closed before a response came)$/],
        copied: [echo('POST', 'copied')],
        with_parts: [JSON_],
        inside_another: ['GET /terse > 200 {"route":"terse"}', JSON_],
        in_threads: Array(200).fill(JSON_),
        in_a_child: [JSON_, JSON_],
      }), { missing: [], others: [] });
      assert.equal(new Set(run.calls.filter((call) => caseOf(call) === 'in_a_child').map((call) => call.pid)).size, 2);
    });

    it('has the program that made each call', () => {
      for (const call of run.calls) assert.equal(call.stack[0].file, 'cases', call.url);
    });
  });

  describe('with a rule for another URL', () => {
    const rules = [
      { id: 'elsewhere', url: '*/nowhere', delayMs: 10 },
      { id: 'answer', url: '*/answer*', response: { status: 200, headers: {}, body: '{"route":"json","ok":true}' } },
      { id: 'moved', url: '*/elsewhere*', response: { status: 302, headers: { location: '/next' }, body: '' } },
    ];
    const MOCKED = 'GET /answer > 200 {"route":"json","ok":true}';
    let options;
    let plugin;
    let origin2;
    before(async () => {
      const mocks = path.join(dir, 'other-mocks.json');
      fs.writeFileSync(mocks, JSON.stringify(rules));
      options = ['--mocks', mocks];
      plugin = path.join(dir, 'plugin.so');
      const made = spawnSync('cc', ['-w', '-shared', '-fPIC', '-o', plugin, path.join(FIXTURES, 'c', 'plugin.c')], { encoding: 'utf8' });
      assert.equal(made.stderr, '');
      origin2 = await startHttp2Origin();
    });
    after(() => origin2?.close());

    /** What has to be printed, if that isn't what the program prints on its own, and the calls in the list. */
    const programs = {
      unset_data: { calls: Array(5).fill(JSON_) },
      left_in_multi: { calls: [MOCKED, /^GET \/moved > 302/, JSON_, /^GET \/moved > 302/, JSON_] },
      not_asked: { calls: [JSON_, 'HEAD /json > 200'] },
      reset_in_multi: {}, // what comes of it depends on the version
      only_connected: { calls: [] },
      asked_twice: { stdout: 'asked_twice 1 /next /elsewhere?case=asked_twice\n', calls: ['GET /elsewhere > 302'] },
      from_a_jump: { calls: [JSON_, JSON_] },
      follows_by_code: { calls: [/^PATCH \/answer x > 200 /, /^PATCH \/method\/moved x > 302/, /^(GET|PATCH) \/method (x )?> 200 (GET|PATCH)$/] },
      port_apart: { calls: [/^GET \/private > 401/, 'GET /private > 200 {"route":"private"}'] },
      shared: { calls: [JSON_, JSON_, JSON_] },
      paused: { calls: [JSON_] },
      by_events: { calls: [MOCKED, JSON_, JSON_] },
      forks_meanwhile: { stdout: 'forks_meanwhile 40\n' },
      forks_that_list: { stdout: 'forks_that_list 40\n' },
      forks_while_listing: { calls: Array(20).fill(JSON_) },
      loads_a_library: { stdout: 'the other thread went on\nfast\n', calls: [JSON_] },
    };
    for (const [name, wanted] of Object.entries(programs)) {
      it(`goes on as always: ${name}`, async (t) => {
        const more = { ...env, PLUGIN: plugin, ASAN_OPTIONS: 'detect_leaks=0' };
        const plain = await alone([cases, name], { env: more });
        // libcurl 8.5 can't go on with a handle whose multi handle is gone.
        if (name === 'left_in_multi' && /^SIG/.test(plain.ended)) return t.skip('this libcurl crashes by itself');
        assert.equal(plain.ended, 'exit code 0');
        const run = await under([cases, name], { env: more, options });
        assert.deepEqual([run.stdout, run.stderr, run.ended], [wanted.stdout ?? plain.stdout, '', plain.ended]);
        for (const call of run.calls) assert.equal(new URL(call.url).host, new URL(origin.url).host);
        if (wanted.calls) assert.deepEqual(differences(run.calls, { [name]: wanted.calls }), { missing: [], others: [] });
        // Forks of a program with threads get stuck in the sanitizer, also without an agent.
        if (!checked || name.startsWith('forks_')) return;
        const again = await under(['sh', '-c', `exec ${checked} ${name}`], { env: more, options });
        assert.deepEqual([again.stdout, again.stderr, again.ended], [run.stdout, '', run.ended], 'with the agent under a sanitizer');
      });
    }

    it('goes on in a fork that comes while netbridge looks for the place of a call', async () => {
      for (const name of ['forks_meanwhile', 'forks_that_list']) {
        const run = await under(['sh', '-c', `exec ${slow} ${name}`], { env, options });
        assert.deepEqual([run.stdout, run.stderr, run.ended], [`${name} 40\n`, '', 'exit code 0']);
      }
    });

    it('takes what a server pushes', async () => {
      for (const name of ['takes_a_push', 'refuses_a_push']) {
        const more = { ...env, ORIGIN2: origin2.url, ASAN_OPTIONS: 'detect_leaks=0' };
        const plain = await alone([cases, name], { env: more });
        const run = await under([cases, name], { env: more, options });
        assert.deepEqual([run.stdout, run.stderr, run.ended], [plain.stdout, plain.stderr, plain.ended]);
        if (!checked) continue;
        const again = await under(['sh', '-c', `exec ${checked} ${name}`], { env: more, options });
        assert.deepEqual([again.stdout, again.stderr, again.ended], [plain.stdout, '', plain.ended]);
      }
    });

    it('may have a library that uses libcurl before we start', async () => {
      const source = path.join(FIXTURES, 'c', 'early.c');
      const [early, program] = ['libearly.so', 'early'].map((name) => path.join(dir, name));
      const lib = [libcurlOf(curl), `-Wl,-rpath,${path.dirname(libcurlOf(curl))}:${dir}`];
      for (const args of [['-shared', '-fPIC', '-o', early, source, ...lib], ['-DPROGRAM', '-o', program, source, early, ...lib]]) {
        assert.equal(spawnSync('cc', ['-w', ...args], { encoding: 'utf8' }).stderr, '');
      }
      const plain = await alone([program], { env });
      assert.match(plain.stdout, /^\[.*ok.*\]\n0, heard 1\n/);
      const run = await under([program], { env, options });
      assert.deepEqual([run.stdout, run.stderr, run.ended], [plain.stdout, '', plain.ended]);
      assert.deepEqual(run.calls.map(told), [JSON_, JSON_]);
    });
  });

  it('ends the way it would without netbridge', async () => {
    const ways = ['by_return', 'by_exit', 'at_once', 'by_a_signal', 'by_hanging', 'with_a_call_at_the_end'];
    await Promise.all(ways.map(async (way) => {
      const { ms, ...plain } = await alone([cases, way], { env });
      const { calls, ...run } = await under([cases, way], { env });
      assert.deepEqual(run, plain, way);
      const wanted = way === 'with_a_call_at_the_end' ? [way, 'at_the_end'] : [way];
      assert.deepEqual(calls.map((call) => `${caseOf(call)} ${told(call)}`), wanted.map((name) => `${name} ${JSON_}`));
    }));
  });

  it('gets the answers that mock rules have', async () => {
    const rules = [
      { id: 'answer', url: '*/json?case=several', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'mocked' } },
      { id: 'patch', url: '*/echo?case=again', method: 'PATCH', response: { status: 201, headers: {}, body: 'patched' } },
      { id: 'refuse', url: '*/gzip?case=several', fail: 'nobody there' },
      { id: 'parts', url: '*/json?case=with_parts', response: { status: 203, headers: {}, body: 'by parts' } },
      { id: 'late', url: '*/json?case=get', delayMs: 600 },
    ];
    const mocks = path.join(dir, 'mocks.json');
    fs.writeFileSync(mocks, JSON.stringify(rules));
    const plain = await alone([cases], { env });
    const { stdout, stderr, calls } = await under([cases], { env, options: ['--mocks', mocks] });
    assert.equal(stderr, '');
    const wanted = plain.stdout
      .replace('several 0 200 /json?case=several {"route":"json","ok":true}', 'several 0 200 /json?case=several mocked')
      .replace('again 0 200 /echo?case=again {"echoed":"two"}', 'again 0 201 /echo?case=again patched')
      .replace('/?case=again {"echoed":"two"}', '/?case=again patched')
      .replace(/^several 0 (-?\d+)$/m, 'several 7 $1')
      // Older versions name another URL that was set before.
      .replace(/with_parts 0 200 .*/, 'with_parts 0 203 /json?case=with_parts by parts');
    assert.equal(stdout, wanted);
    const mocked = calls.filter((call) => call.mocked).map((call) => [call.mocked, call.mockAction, call.status, call.error].filter(Boolean).join(' '));
    assert.deepEqual(mocked.sort(), ['answer response 200', 'late delay 200', 'parts response 203', 'patch response 201', 'refuse fail nobody there']);
    assert.ok(calls.find((call) => call.mocked === 'late').durationMs >= 600);
  });

  it('goes on without a collector, or with a slow one', async () => {
    const { ms, ...plain } = await alone([cases], { env });
    const same = ({ stdout, ended }) => ({ stdout, ended });
    assert.deepEqual(same(await alone([cases], { env: withCollector(9) })), same(plain), 'nobody listens');
    assert.deepEqual(same(await alone([cases], { env: withCollector(origin.port) })), same(plain), 'not the collector');
    const never = await startSlowCollector();
    const stops = await startSlowCollector({ after: 1 });
    try {
      const run = await alone([cases, 'by_exit'], { env: withCollector(never.port) });
      assert.equal(run.ended, 'exit code 7');
      assert.ok(run.ms > 1900 && run.ms < 6000, `${run.ms} ms`);
      // It answers, and then takes nothing in.
      stops.pause();
      const big = await alone([curl, '-s', '-o', '/dev/null', `${origin.url}/big?kb=60000`], { env: withCollector(stops.port, { NETBRIDGE_BODY_LIMIT: '30000000' }) });
      assert.equal(big.ended, 'exit code 0');
      assert.ok(big.ms < 10_000, `${big.ms} ms`);
      await sleep(50);
      assert.deepEqual(never.told, []);
    } finally {
      never.close();
      stops.close();
    }
  });

  it('is not harmed by an error in the agent, wherever that is', async () => {
    const plain = await alone([cases], { env });
    const mocks = path.join(dir, 'faults.json');
    fs.writeFileSync(mocks, JSON.stringify([
      { id: 'answer', url: '*/json?case=several', response: { status: 200, headers: {}, body: 'mocked' } },
      { id: 'refuse', url: '*/gzip?case=several', fail: 'nobody there' },
      { id: 'late', url: '*/slow?*case=stopped', delayMs: 500 },
    ]));
    // The agent is in the program itself here, and a shell in between keeps the other one out.
    const run = (every, options) => under(['sh', '-c', `exec ${faults}`], { env: { ...env, FAIL_EVERY: String(every) }, options });
    for (const some of [[1, 2, 3, 5], [7, 11, 23, 41], [67, 101, 1009, 1_000_000]]) {
      await Promise.all(some.map(async (every) => {
        const [without, withRules] = await Promise.all([run(every, []), run(every, ['--mocks', mocks])]);
        assert.deepEqual([without.stdout, without.stderr, without.ended], [plain.stdout, '', plain.ended], `every ${every}.`);
        assert.deepEqual([withRules.stderr, withRules.ended], ['', plain.ended], `every ${every}., with rules`);
        if (every === 1) assert.deepEqual(without.calls, []);
        if (every === 1_000_000) assert.ok(without.calls.length > 200 && withRules.calls.some((call) => call.mocked === 'refuse'));
      }));
    }
  });

  it('is left alone if it was built with a sanitizer', async () => {
    if (!sanitized) return; // there is no library for that here
    assert.equal(curlAgent(sanitized, process.env), undefined);
    const { stdout, calls } = await under([sanitized, 'by_return'], { env });
    assert.match(stdout, /^by_return 0 200 /);
    assert.deepEqual(calls, []);
  });
});
