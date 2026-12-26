/**
 * Apps on the JVM. They must not notice netbridge, and their calls have to be
 * in the list, each under the request it was made for. The app for that is
 * built here, with the JDK in JAVA_HOME or on the PATH, which has to be one for
 * Java 17 or later. Without one, or without the libraries from Maven Central,
 * the tests are left out, unless NETBRIDGE_TEST_JAVA names the `java` that the
 * app has to run on, see ci.yml. In CI they have jobs of their own, and are left
 * out in all others.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { build } from './fixtures/java/build.mjs';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { grpcCodeName } = require('../dist/grpc.js');
const { hasJavaAgent, javaAgent, javaOptions } = require('../dist/java.js');
const windows = process.platform === 'win32';
const given = process.env.NETBRIDGE_TEST_JAVA;
const java = given ?? (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java');
/** The option that has the JVM load it. */
const AGENT = javaAgent(path.join(ROOT, 'dist'));

/** Why there are no tests, if there are none. */
let missing = AGENT ? !given && process.env.CI && 'another job in CI does this' : 'netbridge was built without the agent';
/** What `java` needs for each of the apps, see the build script. */
let apps;
if (!missing) {
  try {
    apps = await build();
  } catch (err) {
    missing = `the app can't be built: ${err.message.slice(0, 1000)}`;
  }
}
if (given) assert.ok(!missing, missing);

/** 8, 11, 17 and so on. */
const version = Number(/version "(?:1\.)?(\d+)/.exec(spawnSync(java, ['-version'], { encoding: 'utf8', env: { ...process.env, JAVA_TOOL_OPTIONS: '' } }).stderr)?.[1]);

/** Text without what is different each time. The JVM itself says that it has our agent, and has no way not to. */
const same = (text) =>
  text
    .replaceAll('\r\n', '\n')
    .replace(/^Picked up JAVA_TOOL_OPTIONS: .*\n/gm, '')
    // Lines of a log begin with the time, and objects have their address.
    .replace(/^\w{3} \d\d?, \d{4} \d.*? [AP]M /gm, '')
    // Java 24 and later say this of a Netty that was there before them.
    .replace(/^WARNING: .*(sun\.misc\.Unsafe|io\.netty\.).*\n/gm, '')
    // And this, if it has looked for a library of its own for the system.
    .replace(/^WARNING: A restricted method in java\.lang\.System .*\n(WARNING: .*\n)*\n?/gm, '')
    // On macOS it warns that it has no library to ask the system for the servers of DNS.
    .replace(/^io\.netty\.resolver\.dns\.DnsServerAddressStreamProviders <clinit>\n/gm, '')
    .replace(/@[0-9a-f]{5,8}\b/g, '');

describe('an app on the JVM', { skip: missing, concurrency: 3 }, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-java-')));
  const temporary = path.join(dir, 'tmp');
  fs.mkdirSync(temporary);
  let origin;
  before(async () => {
    // A client that is about to use a connection in the moment in which the server closes it gets an error, with netbridge or without. So the server keeps them.
    origin = await startOrigin({ keepAliveMs: 600_000 });
  });
  after(async () => {
    await origin?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const write = (name, text) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const writeRules = (name, rules) => write(name, JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));
  const envOf = (env) => ({ ORIGIN: origin.url, NETBRIDGE_DEBUG: '1', ...env });
  /** Without the file in /tmp that others can read its counters from. If another JVM has a lock on that, it prints a warning. */
  const JVM = [java, '-XX:-UsePerfData'];
  /** In English, and its files in our folder. Not where it runs: on Windows `java` puts the names of files there in place of `vertx*`. */
  const commandOf = (args, app = 'javax') => [...JVM, '-Duser.language=en', '-Duser.country=US', `-Djava.io.tmpdir=${temporary}`, ...apps[app], 'shop.Main', ...args];

  /** Run a part of the app to its end, without netbridge. */
  async function alone(args, { env, app, command = commandOf(args, app) } = {}) {
    const child = spawn(command[0], command.slice(1), { cwd: dir, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. `look` gets it before it stops. */
  async function under(args, { env, app, command = commandOf(args, app), options = [], cli, timeoutMs = 100_000, look } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd: dir, cli });
    try {
      const { printed } = nb;
      const end = /\n?\[netbridge\] the command ended \((.*?)\)[\s\S]*$/;
      await waitFor(() => end.test(printed.stderr), { timeoutMs, label: `the end of the command\n${nb.output}` });
      const calls = await nb.waitForRequests((list) => list.every(settled), 'settled calls');
      await look?.(nb);
      const stderr = printed.stderr.replace(end, '').replace(/^\s*netbridge v.*\n\n(?: +mocks: .*\n\n)?/m, '');
      return { stdout: same(printed.stdout), stderr: same(stderr), ended: end.exec(printed.stderr)[1], calls };
    } finally {
      await nb.stop();
    }
  }

  const pathOf = (call) => new URL(call.url).pathname;
  const queryOf = (call) => new URL(call.url).search.slice(1);
  const caseOf = ({ url, reqHeaders }) => reqHeaders['x-case'] ?? new URL(url).searchParams.get('case') ?? '';
  const told = ({ method, url, reqBody, status, statusText, grpc, resBody, cancelled, error }) => {
    // The words for it are those of the system.
    const how = /refused|^ConnectException$/i.test(error) ? 'refused' : error?.replace(/(\(certificate_unknown\) )?(PKIX path building failed).*/, '$2');
    const said = grpc ? [status, grpcCodeName(grpc.code), !error && grpc.message] : [status, statusText];
    const answer = resBody?.replace(/^(x+|b+)$/, (all) => all[0]);
    return [method, new URL(url).pathname, reqBody, '>', ...said, answer === 'x' ? '' : answer, cancelled && 'cancelled', how].filter(Boolean).join(' ');
  };

  const JSON_ = 'GET /json > 200 OK {"route":"json","ok":true}';
  const echo = (body, method = 'POST') => `${method} /echo ${body} > 200 OK ${JSON.stringify({ echoed: body })}`;
  const HERE = 'GET /Here > 201 {"route":"terse"}';
  const UNTRUSTED = 'GET /Here > SSLHandshakeException: PKIX path building failed';
  /** The calls of cases that every client has: what was sent, and what came of it. The names begin with that of the client. */
  const COMMON = {
    Big: ['GET /big > 200 OK b'],
    ClosedByTheServer: ['GET /boom > NoHttpResponseException: The target server failed to respond'],
    // The garbage of the request goes before the app reads the response.
    Collected: [echo('one ü'), JSON_],
    Form: [echo('a=b+c')],
    Get: [JSON_],
    GivenUp: ['GET /slow > 200 OK cancelled'],
    Gzip: ['GET /gzip > 200 OK {"route":"gzip","compressed":true}'],
    Head: ['HEAD /json > 200 OK'],
    // It does not wait to be told that this was all.
    JustEnough: [JSON_],
    NotFound: ['GET /nowhere > 404 Not Found'],
    // Few read what came along with the first answer.
    Password: [/^GET \/private > 401( Unauthorized)?( \{"who":"are you"\})?$/, 'GET /private > 200 OK {"route":"private"}'],
    Post: [echo('one ü')],
    Proxied: [JSON_],
    Redirect: ['GET /moved > 302 Found', JSON_],
    Refused: ['GET / > refused'],
    // It may have waited too long for the headers already.
    TooSlow: [/^GET \/slow >( 200 OK)? SocketTimeoutException: (timeout|Read timed out)$/],
    Upload: [echo('one two', 'PUT')],
  };
  const CLIENTS = {
    url: {
      ClosedByTheServer: ['GET /boom > SocketException: Unexpected end of file from server'],
      Dropped: ['GET /reset > 200 OK {"route":"reset"}', 'POST /reset again > 200 OK {"route":"reset"}'],
      Form: undefined,
      NoRedirect: ['GET /moved > 302 Found it is somewhere else'],
      StatusOnly: ['GET /json > 200 OK cancelled'],
      UploadOfKnownLength: [echo('one')],
      UploadTooLong: ['POST /echo four > IOException: too many bytes written'],
    },
    ok: {
      Cancelled: [/^GET \/slow > 200 OK (SocketException|IOException): \w+( \w+)*$/],
      ClosedByTheServer: [/^GET \/boom > (EOFException: \\n not found: .*|IOException: unexpected end of stream .*)$/],
      Enqueue: [JSON_, JSON_],
      Form: [/^POST \/echo --part\r\nContent-Disposition: form-data; name="id"\r\n[^>]*> 200 OK \{"echoed":"--part/],
      Interceptors: [JSON_],
      WebSocket: ['GET /socket > 101 Switching Protocols'],
    },
    hc4: {
      AtTheSameTime: [JSON_, JSON_],
      ClosedByTheServer: Array(4).fill(COMMON.ClosedByTheServer[0]),
      Handler: [JSON_],
      Redirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
    },
    hc5: {
      ClosedByTheServer: ['POST /boom > NoHttpResponseException: The target server failed to respond'],
      // To close it reads all that is left.
      GivenUp: ['GET /slow > 200 OK'],
      Redirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
    },
    // This one has no words for the status.
    jdk: {
      Async: [JSON_],
      AtTheSameTime: [JSON_, JSON_, JSON_],
      BadRequests: ["GET /json > 200 OK IllegalStateException: the app's own"],
      // Before Java 16 the request goes on, for as long as the process does.
      Cancelled: [version >= 16 ? 'GET /slow > 200 OK CancellationException: the app has cancelled it' : /^GET \/slow > 200( cancelled)?$/],
      ClosedByTheServer: [/^POST \/boom( x)? > EOFException: EOF reached while reading$/],
      Form: undefined,
      Gzip: undefined,
      InputStream: COMMON.Big,
      Big: undefined,
      Lines: [JSON_],
      Mapped: [JSON_],
      OwnSubscriber: [JSON_],
      RefusedAsync: COMMON.Refused,
      Secure: [HERE, 'POST /Echo hello > 200 hello{"route":"terse"}'],
      SecureAtOnce: [HERE, ...Array(5).fill(HERE.replace('Here', 'Pool'))],
      SecureProxied: [HERE],
      SecureUntrusted: [UNTRUSTED],
      Timeout: [/^GET \/ > (HttpConnectTimeoutException: HTTP connect timed out|\w+.*)$/],
      TooSlow: undefined,
      WebSocket: ['GET /socket > 101'],
    },
    // Spring's WebClient, and Reactor Netty itself.
    web: {
      AtTheSameTime: Array(5).fill(JSON_),
      Cancelled: ['GET /silent > CancellationException: the app has cancelled it'],
      ClosedByTheServer: ['GET /boom > PrematureCloseException: Connection prematurely closed BEFORE response'],
      Elsewhere: [JSON_, 'GET /terse > 200 {"route":"terse"}'],
      Filters: [JSON_, JSON_, JSON_],
      Http2: Array(2).fill('POST /Echo hello > 201 Created hello{"route":"terse"}'),
      JustEnough: undefined,
      Pipelined: [],
      Reactor: [JSON_],
      ReactorBaseUrl: [echo('one two')],
      ReactorDeferred: [JSON_],
      Redirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
      Retrieve: [JSON_],
      TooSlow: [/^GET \/slow >( 200 OK)? ReadTimeoutException$/],
      WebSocket: ['GET /socket > 101 Switching Protocols'],
    },
    // The client of Vert.x, and the WebClient that is made of it.
    vertx: {
      AtTheSameTime: Array(12).fill(JSON_),
      Cancelled: ['GET /silent > CancellationException: the app has cancelled it'],
      ClosedByTheServer: ['GET /boom > HttpClosedException: Connection was closed'],
      Collected: undefined,
      Elsewhere: [JSON_],
      Handlers: [JSON_],
      Http2: Array(3).fill('POST /Echo hello > 201 hello{"route":"terse"}'),
      Http2AtOnce: Array(3).fill('POST /Echo hello > 201 hello{"route":"terse"}'),
      Http2Reset: ['GET /Reset > StreamResetException: Stream reset: 2', 'GET /Silent > CancellationException: the app has cancelled it'],
      Http2Secure: Array(3).fill('POST /Echo hello > 201 hello{"route":"terse"}'),
      InWorker: [JSON_],
      JustEnough: undefined,
      Paused: COMMON.Big,
      Pipelined: [],
      Pipelining: ['GET /slow-ish > 200 OK ok', JSON_, echo('three')],
      Redirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
      TooSlow: [/^GET \/silent > NoStackTraceTimeoutException: The timeout period of 200ms has been exceeded /],
      Web: [JSON_],
      WebOfHost: [JSON_],
      WebPost: [echo('one ü')],
      WebRedirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
      WebRefused: COMMON.Refused,
      WebSocket: ['GET /socket > 101 Switching Protocols'],
      WebSocketRefused: ['GET /socket > refused'],
      WebTooSlow: [/^GET \/silent > NoStackTraceTimeoutException: The timeout period of 200ms has been exceeded /],
    },
    // AsyncHttpClient. Version 3 has HTTP/2 over TLS.
    ahc: {
      AtTheSameTime: Array(12).fill(JSON_),
      Cancelled: ['GET /silent > CancellationException: the app has cancelled it'],
      // It tries again.
      ClosedByTheServer: Array(2).fill('GET /boom > RemotelyClosedException: Remotely closed'),
      Collected: undefined,
      File: [echo('from a file', 'PUT')],
      JustEnough: undefined,
      NoRedirect: ['GET /moved > 302 Found it is somewhere else'],
      OneByOne: [JSON_, echo('OK')],
      Redirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
      Secure: [HERE, 'POST /Echo hello > 200 hello{"route":"terse"}'],
      SecureAtOnce: [HERE, ...Array(5).fill(HERE.replace('Here', 'Pool'))],
      SecureProxied: [HERE],
      TooSlow: [/^GET \/silent > TimeoutException: Read timeout to \S+ after 300 ms$/],
      TooSlowInAll: [/^GET \/slow > 200 OK TimeoutException: Request timeout to \S+ after 300 ms$/],
      Untrusted: ['GET /Here > ConnectException: PKIX path building failed'],
      WebSocket: ['GET /socket > 101 Switching Protocols'],
    },
    // The AWS SDK's client for calls that don't block.
    aws: {
      AtTheSameTime: Array(12).fill(JSON_),
      Cancelled: ['GET /silent > CancellationException: the app has cancelled it'],
      ClosedByTheServer: [/^GET \/boom > IOException: The connection was closed during the request\. /],
      Collected: undefined,
      FromTheHandler: [JSON_, echo('next')],
      Gzip: undefined,
      Http2: [...Array(2).fill('GET /Here > 201 Created {"route":"terse"}'), 'POST /Echo hello > 200 OK hello{"route":"terse"}'],
      JustEnough: undefined,
      Redirect: ['GET /moved > 302 Found it is somewhere else'],
      Secure: [HERE, HERE, 'POST /Echo hello > 200 hello{"route":"terse"}'],
      TooSlow: [/^GET \/silent > IOException: Read timed out /],
      Untrusted: [UNTRUSTED],
    },
    micronaut: {
      AtTheSameTime: Array(12).fill(JSON_),
      Blocking: [JSON_],
      Cancelled: ['GET /silent > CancellationException: the app has cancelled it'],
      CancelledLater: COMMON.GivenUp,
      ClosedByTheServer: [JSON_, 'GET /boom > ResponseClosedException: Connection closed before response was received'],
      Collected: undefined,
      Dropped: Array(2).fill('GET /reset > 200 OK {"route":"reset"}'),
      InParts: COMMON.Big,
      JsonStream: [JSON_],
      JustEnough: undefined,
      NoRedirect: ['GET /moved > 302 Found it is somewhere else'],
      OneByOne: [JSON_, echo('OK')],
      PassedOn: [JSON_],
      Redirect: ['GET /moved > 302 Found it is somewhere else', JSON_],
      Retrieved: [JSON_],
      Secure: [...Array(2).fill('GET /Here > 201 Created {"route":"terse"}'), 'POST /Echo hello > 200 OK hello{"route":"terse"}'],
      SecureAtOnce: ['GET /Here > 201 Created {"route":"terse"}', ...Array(5).fill('GET /Pool > 201 Created {"route":"terse"}')],
      SecureOld: [HERE],
      SecureProxied: ['GET /Here > 201 Created {"route":"terse"}'],
      TooSlow: ['GET /silent > ReadTimeoutException: Read Timeout'],
      TooSlowInAll: ['GET /silent > ReadTimeoutException: Read Timeout'],
      TooSlowToEnd: COMMON.GivenUp,
      Untrusted: [UNTRUSTED],
    },
    // One that somebody has made with Netty, and that netbridge doesn't know.
    netty: {
      ...Object.fromEntries(Object.keys(COMMON).map((name) => [name, undefined])),
      Again: Array(3).fill(echo('again')),
      ClosedByTheServer: ['GET /boom > ClosedChannelException: the connection was closed'],
      Get: COMMON.Get,
      GivenUp: COMMON.GivenUp,
      Http2: ['POST /Echo hello > 200 OK hello{"route":"terse"}'],
      Pipelined: ['GET /slow-ish > 200 OK ok', JSON_, echo('three')],
      Post: COMMON.Post,
      Secure: ['POST /Echo hello > 200 hello{"route":"terse"}'],
      Upload: COMMON.Upload,
    },
    secure: Object.fromEntries(['Url', 'OkHttp', 'Apache4', 'Apache5'].flatMap((name) => [[name, [HERE]], [`${name}Proxied`, [HERE]], ...(name === 'Apache5' ? [] : [[`${name}Untrusted`, [UNTRUSTED]]])])),
  };
  /** All cases of these clients, with their calls. The lists are new ones each time: a test may add to its own, and others run at the same time. */
  const expected = (...clients) =>
    Object.fromEntries(clients.flatMap((client) =>
      Object.entries({ ...(client === 'secure' ? {} : COMMON), ...CLIENTS[client] })
        .filter(([, calls]) => calls)
        .map(([name, calls]) => [client + name, client === 'jdk' ? calls.map((call) => (call instanceof RegExp ? call : call.replace(/(> \d+) (OK|Found|Not Found)\b/, '$1'))) : [...calls]]),
    ));

  /** Run these cases with and without netbridge, and compare. Resolves with the calls. */
  async function compared(app, names) {
    const [plain, { calls, ...run }] = await Promise.all([alone(['Cases', ...names], { app }), under(['Cases', ...names], { app })]);
    // What they end with depends on where they were in that moment.
    for (const one of [plain, run]) one.stdout = one.stdout.replace(/^(jdkCancelled|jdkGivenUp|okTooSlow|okCancelled|webTooSlow) .*$/gm, '$1');
    // How a server got to its handler depends on the moment: whether a request had to wait, and which thread took it.
    const onTheWay = /^\t+at (?!.*netbridge)(io\.netty|reactor\.netty\.http\.server\.HttpTrafficHandler|org\.apache\.(coyote|tomcat)|org\.eclipse\.jetty\.(io|util\.thread)|org\.jboss\.threads|org\.xnio|(java\.base\/)?java\.util\.concurrent)\..*\n/gm;
    for (const one of [plain, run]) one.stderr = one.stderr.replace(onTheWay, '').replace(/^(\t+\.\.\. )\d+ (?=more|common frames)/gm, '$1');
    // Netty says so if the server drops a connection with a reset, or the AWS SDK its own. AsyncHttpClient does if it is closed while it looks for idle ones.
    const byChance = /^io\.netty\.(channel\.DefaultChannelPipeline onUnhandledInboundException\nWARNING: .*\njava\.(net\.Socket|io\.IO)Exception: (Connection reset|An error occurred on the connection)|util\.HashedWheelTimer\$HashedWheelTimeout run\nWARNING: ).*\n(.+\n)*\n?/gm;
    for (const one of [plain, run]) one.stderr = one.stderr.replace(byChance, '');
    // Spring names the connection in its log.
    for (const one of [plain, run]) one.stderr = one.stderr.replace(/^(SEVERE: |ERROR .*)\[[\da-f]{8}-\d+\]/gm, '$1[…]');
    // On Windows a client doesn't always take the drop of a connection well, with netbridge or without: it loses what it hasn't read yet.
    for (const [name, error] of Object.entries({ urlDropped: 'SocketException', micronautDropped: 'HttpClientException: .*Connection reset' })) {
      if (process.platform !== 'win32' || ![plain, run].some((one) => new RegExp(`^${name} ${error}`, 'm').test(one.stdout))) continue;
      for (const one of [plain, run]) one.stdout = one.stdout.replace(new RegExp(`^${name} .*\\n`, 'm'), '');
    }
    assert.deepEqual(run, plain);
    assert.equal(plain.ended, 'exit code 0');
    return { calls, seen: Object.fromEntries(plain.stdout.trim().split('\n').map((line) => [line.split(' ')[0], line.slice(line.indexOf(' ') + 1)])) };
  }

  function assertCalls(wanted, calls, names) {
    assert.deepEqual(names.filter((name) => !(name in wanted)), [], 'cases that nothing is known of');
    for (const name of names) {
      const found = calls.filter((call) => caseOf(call) === name && call.source !== 'inbound').map(told);
      const lacking = wanted[name].filter((one) => {
        const i = one instanceof RegExp ? found.findIndex((text) => one.test(text)) : found.indexOf(one);
        if (i >= 0) found.splice(i, 1);
        return i < 0;
      });
      assert.deepEqual({ lacking, others: found }, { lacking: [], others: [] }, name);
    }
  }

  /** Every call that a server of the app has made has the request as its parent that it was made for. */
  function assertParents(calls) {
    const made = calls.filter((call) => caseOf(call).startsWith('in-'));
    for (const call of made) {
      if (caseOf(call).endsWith('Worker') && !call.parentId) continue;
      const parent = calls.find(({ id }) => id === call.parentId);
      assert.deepEqual([parent && caseOf(parent), parent?.source], [caseOf(call).slice(3), 'inbound'], call.url);
    }
    return made;
  }

  const DATE = ['connection', 'date', 'keep-alive', 'transfer-encoding'];

  describe('that calls others in many ways', { concurrency: 2 }, () => {
    let calls;
    let seen;
    before(async () => {
      ({ calls, seen } = await compared('javax', ['url*', 'ok*', 'hc4*', 'hc5*', 'jdk*', 'secure*']));
    });

    it('has each call in the list', () => {
      assertCalls(expected('url', 'ok', 'hc4', 'hc5', 'jdk', 'secure'), calls, Object.keys(seen));
      assertParents(calls);
      const clients = version >= 11 ? ['hc4', 'hc5', 'jdk', 'ok', 'secure', 'url'] : ['hc4', 'hc5', 'ok', 'secure', 'url'];
      assert.deepEqual([...new Set(Object.keys(seen).map((name) => /^[a-z]+\d?/.exec(name)[0]))].sort(), clients);
    });

    it('has the line that each call was made from', () => {
      const all = calls.filter((call) => call.source !== 'inbound' && !caseOf(call).startsWith('in-'));
      for (const call of all) {
        const name = caseOf(call);
        // This one hands its calls to a pool.
        if (name === 'hc4AtTheSameTime') continue;
        const line = call.stack.find((one) => one.name.endsWith(`.${name}`));
        assert.ok(line, `${call.url} is from ${JSON.stringify(call.stack)}`);
        // Only the sources of the first part are where those of a project are.
        const file = [path.resolve(dir, line.file), ...['java11', 'javax'].map((part) => path.join(FIXTURES, 'java', 'src', part, 'java', line.file))].find((one) => fs.existsSync(one));
        assert.ok(file, `${call.url} is from ${line.file}`);
        const source = fs.readFileSync(file, 'utf8').split(/\r?\n/);
        const start = source.findIndex((text) => text.includes(`Object ${name}()`)) + 1;
        const end = source.findIndex((text, i) => i >= start && text.startsWith('    }')) + 1;
        assert.ok(start > 0 && line.line > start && line.line < end, `${call.url} is from ${line.file}:${line.line}, and ${name} from ${start} to ${end}`);
      }
      assert.ok(all.filter((call) => fs.existsSync(path.resolve(dir, call.stack[0].file))).length > 50);
    });

    it('has the headers that go out by themselves', () => {
      const of = (name) => calls.find((call) => caseOf(call) === name).reqHeaders;
      const host = new URL(origin.url).host;
      assert.deepEqual(of('okGet'), { 'x-of': 'the app', host, connection: 'Keep-Alive', 'accept-encoding': 'gzip', 'user-agent': 'okhttp/4.12.1' });
      const { 'user-agent': agent, accept, ...others } = of('urlGet');
      assert.match(agent, /^Java\//);
      assert.ok(accept);
      assert.deepEqual(others, { 'x-of': 'the app', host, connection: 'keep-alive' });
      for (const name of ['hc4Get', 'hc5Get', ...(version >= 11 ? ['jdkGet'] : [])]) {
        assert.equal(of(name)['x-of'], 'the app', name);
        assert.match(of(name)['user-agent'], /^(Apache-HttpClient|Java-http-client)\//, name);
      }
    });

    it('knows which calls went over HTTP/2', () => {
      const secure = calls.filter((call) => /^(secure|jdkSecure)/.test(caseOf(call)) && call.source !== 'inbound' && call.status);
      assert.ok(secure.length >= 8);
      for (const call of secure) assert.equal(call.http2 ?? false, /OkHttp|jdk/.test(caseOf(call)), caseOf(call));
    });
  });

  it('is captured with an older OkHttp', async () => {
    const { calls, seen } = await compared('okhttp3', ['ok*']);
    assertCalls(expected('ok'), calls, Object.keys(seen));
  });

  /** Spring 5 with the first Reactor Netty that netbridge knows, and from Java 17 on Spring 7 with the latest. */
  const WEBFLUX = ['webflux5', ...(version >= 17 ? ['webflux7'] : [])];
  for (const app of WEBFLUX) {
    it(`is captured with WebClient, in ${app}`, async () => {
      const { calls, seen } = await compared(app, ['web*']);
      const names = Object.keys(seen);
      assertCalls(expected('web'), calls, names);
      assert.ok(names.length >= 26, String(names));
      assert.deepEqual(assertParents(calls).map(caseOf).sort(), ['in-webHttp2', 'in-webHttp2', 'in-webPipelinedOne', 'in-webPipelinedOne', 'in-webPipelinedTwo']);
      for (const call of calls.filter((one) => one.source !== 'inbound' && caseOf(one).startsWith('web'))) {
        // Something subscribes to this one after a while, and nobody has asked Spring for it.
        if (caseOf(call) !== 'webReactorDeferred') assert.equal(call.stack[0].name, `WebClients.${caseOf(call)}`, call.url);
        assert.equal(call.http2 ?? false, caseOf(call) === 'webHttp2', call.url);
      }
      const { 'user-agent': agent, ...others } = calls.find((call) => caseOf(call) === 'webGet').reqHeaders;
      assert.match(agent, /^ReactorNetty\//);
      assert.deepEqual(others, { 'x-of': 'the app', host: new URL(origin.url).host, accept: '*/*' });
      assert.equal(calls.find((call) => caseOf(call) === 'webFilters').reqHeaders['x-token'], '«redacted»');
    });
  }

  /** Vert.x 4, which is for Java 8 too, and 5. */
  const VERTX = ['vertx4', ...(version >= 11 ? ['vertx5'] : [])];
  for (const app of VERTX) {
    it(`is captured with the client of Vert.x, in ${app}`, async () => {
      const { calls, seen } = await compared(app, ['vertx*']);
      const names = Object.keys(seen);
      assertCalls(expected('vertx'), calls, names);
      assert.ok(names.length >= 35, String(names));
      const wanted = [...['vertxHttp2', 'vertxHttp2AtOnce', 'vertxHttp2Secure'].flatMap((name) => Array(3).fill(name)), 'vertxPipelinedOne', 'vertxPipelinedOne', 'vertxPipelinedTwo'];
      assert.deepEqual(assertParents(calls).map(caseOf).sort(), wanted.map((name) => `in-${name}`).sort());
      for (const call of calls.filter((one) => caseOf(one).startsWith('vertx'))) {
        if (call.source !== 'inbound') assert.ok(call.stack.some(({ name }) => name === `VertxClients.${caseOf(call)}`), `${call.url} is from ${JSON.stringify(call.stack)}`);
        if (call.status) assert.equal(call.http2 ?? false, /^vertxHttp2/.test(caseOf(call)), call.url);
      }
      assert.deepEqual(calls.find((call) => caseOf(call) === 'vertxGet').reqHeaders, { 'x-of': 'the app', host: new URL(origin.url).host });
      assert.match(calls.find((call) => caseOf(call) === 'vertxWeb').reqHeaders['user-agent'], /^Vert\.x-WebClient\//);
    });
  }

  const ON_NETTY = {
    netty41: ['ahc', 'aws', 'netty'],
    ...(version >= 11 && { netty42: ['ahc', 'aws', 'netty'] }),
    ...(version >= 17 && { micronaut4: ['micronaut'] }),
    ...(version >= 25 && { micronaut5: ['micronaut'] }),
  };
  for (const [app, clients] of Object.entries(ON_NETTY)) {
    it(`is captured with others that are built on Netty: ${clients.join(', ')} in ${app}`, async () => {
      const { calls, seen } = await compared(app, clients.map((client) => `${client}*`));
      const names = Object.keys(seen);
      const wanted = expected(...clients);
      // This version tries once more if the connection was not a new one. It is one if that of the request before isn't back in the pool yet.
      const tries = calls.filter((call) => caseOf(call) === 'micronautClosedByTheServer' && pathOf(call) === '/boom').length;
      if (app === 'micronaut5' && tries > 1) wanted.micronautClosedByTheServer.push(wanted.micronautClosedByTheServer[1]);
      assertCalls(wanted, calls, names);
      // But for the one that `compared` may leave out on Windows.
      assert.deepEqual(names.sort(), Object.keys(wanted).filter((name) => name !== 'micronautDropped' || name in seen).sort());
      assertParents(calls);
      const isHttp2 = new RegExp(`^(${app === 'netty42' ? 'ahcSecure|' : ''}awsHttp2|nettyHttp2|micronautSecure(?!Old))`);
      const classes = { ahc: 'AsyncClients', aws: 'AwsClients', micronaut: 'MicronautClients' };
      for (const call of calls.filter((one) => names.includes(caseOf(one)))) {
        const name = caseOf(call);
        if (call.status) assert.equal(call.http2 ?? false, isHttp2.test(name), call.url);
        const type = classes[/^[a-z]+/.exec(name)[0]];
        // It is only seen on its way out, in a thread of Netty.
        if (call.source !== 'inbound' && type) assert.ok(call.stack.some((line) => line.name === `${type}.${name}`), `${call.url} is from ${JSON.stringify(call.stack)}`);
      }
      for (const client of clients.filter((one) => one !== 'netty')) assert.equal(calls.find((call) => caseOf(call) === `${client}Get`).reqHeaders['x-of'], 'the app');
    });
  }

  it('is held up by a rule with a client that netbridge doesn\'t know, and gets no answer from one', async () => {
    const mocks = writeRules('unknown.json', [
      { id: 'late', url: '*nettyGet', delayMs: 700 },
      { id: 'second', url: '*/json?case=nettyPipelined', delayMs: 300 },
      { id: 'http2', url: '*nettyHttp2', delayMs: 300 },
      { id: 'answer', url: '*nettyPost', response: { status: 418, headers: {}, body: '' } },
    ]);
    const args = ['Cases', 'nettyGet', 'nettyPost', 'nettyPipelined', 'nettyHttp2'];
    const [plain, { calls, ...run }] = await Promise.all([alone(args, { app: 'netty41' }), under(args, { app: 'netty41', options: ['--mocks', mocks] })]);
    assert.deepEqual(run, plain);
    const wanted = expected('netty');
    assertCalls(wanted, calls, Object.keys(wanted).filter((name) => args.includes(name)));
    const own = calls.filter((call) => /^netty/.test(caseOf(call)) && call.source !== 'inbound');
    assert.deepEqual(own.map((call) => call.mocked).filter(Boolean).sort(), ['http2', 'late', 'second']);
  });

  // Those of Java 17 and later, and those that came before.
  const SERVERS = { javax: ['tomcat9', 'jetty9', 'httpServers'], ...Object.fromEntries(WEBFLUX.map((app) => [app, ['onNetty']])), ...Object.fromEntries(VERTX.map((app) => [app, ['onVertx']])), ...(version >= 17 && { jakarta: ['tomcat11', 'jetty12', 'undertow2'] }) };
  for (const [app, servers] of Object.entries(SERVERS)) {
    it(`has the calls of its server under the requests they were made for, with ${servers.join(', ')} in ${app}`, async () => {
      const { calls, seen } = await compared(app, servers.map((server) => `${server}*`));
      const names = Object.keys(seen);
      assert.ok(names.length >= 17 * servers.length);
      const made = assertParents(calls);
      for (const name of names) {
        const requests = calls.filter((call) => call.source === 'inbound' && caseOf(call) === name);
        const own = made.filter((call) => caseOf(call) === `in-${name}`);
        if (name.endsWith('None')) {
          assert.deepEqual([requests, own], [[], []], name);
          continue;
        }
        if (name.endsWith('Worker')) {
          // A thread that a library has made during the first of them is there for the others too. Nobody knows for which.
          const isFirst = name === names.find((other) => other.endsWith('Worker'));
          assert.deepEqual([requests.length, own.map((call) => !!call.parentId)], [isFirst ? 1 : 0, [isFirst]], name);
          continue;
        }
        assert.ok(requests.length && own.length, name);
        const [asked] = calls.filter((call) => call.source !== 'inbound' && caseOf(call) === name);
        for (const request of requests) {
          assert.equal(request.url, asked.url);
          assert.equal(request.method, asked.method);
          // What came of it is for the server to say, once the app is done with it.
          if (request.error) assert.match(`${name} ${request.error}`, /^(httpServers|jetty\d+)Fails IllegalStateException: oops$/);
          else assert.equal(request.status, asked.status, name);
        }
      }
      const { reqHeaders, resHeaders } = calls.find((call) => call.source === 'inbound' && caseOf(call) === `${servers[0]}Echo`);
      assert.deepEqual([reqHeaders['x-case'], reqHeaders['content-type'], resHeaders['x-server']], [`${servers[0]}Echo`, 'application/x-www-form-urlencoded', 'one']);
      assert.deepEqual(Object.keys(resHeaders).filter((name) => !DATE.includes(name) && !/^content-/.test(name)), ['x-server']);
    });
  }

  describe('that uses gRPC', { concurrency: true }, () => {
    let calls;
    before(async () => {
      ({ calls } = await compared('grpc', ['grpc*']));
    });

    const SHOP = 'POST /shop.v1.Shop';
    const TWO = '[{"id":"1"},{"id":"2"}]';
    const shoe = (id) => `{"id":"${id}","name":"Shoe ü","price":{"cents":"9007199254740993","currency":"EUR"},"tags":["new","red"],"kind":"SHOE","weight":0.5,"image":"AP8=","sizes":{"m":3}}`;
    const UNARY = [
      `${SHOP}/GetProduct {"id":"7"} > 200 OK ${shoe(7)}`,
      `${SHOP}/GetProduct {"id":"none"} > 200 NOT_FOUND no such product: ü`,
      `${SHOP}/GetProduct {"id":"oops"} > 200 UNKNOWN Application error processing RPC`,
      `${SHOP}/GetProduct {"id":"8"} > 200 OK ${shoe(8)}`,
    ];

    it('has each call in the list', () => {
      const wanted = {
        grpcAsync: [UNARY[0]],
        grpcCancelled: [`${SHOP}/GetProduct > CANCELLED the app canceled the call`],
        grpcFoundSoon: [UNARY[0]],
        grpcInProcess: UNARY,
        grpcOkHttp: UNARY,
        grpcRefused: [`${SHOP}/GetProduct {"id":"7"} > UNAVAILABLE refused`],
        grpcStreams: [
          `${SHOP}/ListProducts {} > 200 OK ${TWO}`,
          /^POST \/shop\.v1\.Shop\/ListProducts \{"id":"all"\} > 200 CANCELLED .*\[\{"id":"1"\}\] cancelled$/,
          `${SHOP}/AddProducts ${TWO} > 200 OK {"count":2}`,
          `${SHOP}/Chat ${TWO} > 200 OK ${TWO}`,
        ],
        grpcTooLate: [`${SHOP}/GetProduct {"id":"late"} > DEADLINE_EXCEEDED the deadline was over`],
        grpcUnary: UNARY,
      };
      assertCalls(wanted, calls, Object.keys(wanted));
    });

    it('has the calls of a server under the request they were made for', () => {
      assertParents(calls);
      const requests = (name) => calls
        .filter((call) => call.source === 'inbound' && caseOf(call) === name)
        .map(({ id, url, grpc, error }) => [new URL(url).pathname.split('/').pop(), error ?? `${grpcCodeName(grpc.code)}${grpc.message ? ` ${grpc.message}` : ''}`, calls.filter((call) => call.parentId === id).length].join(' '));
      const unary = ['GetProduct OK 1', 'GetProduct NOT_FOUND no such product: ü 1', 'GetProduct UNKNOWN IllegalStateException: oops 1', 'GetProduct OK 1'];
      for (const name of ['grpcUnary', 'grpcOkHttp', 'grpcInProcess']) assert.deepEqual(requests(name), unary, name);
      const [whole, cut, ...others] = requests('grpcStreams');
      assert.deepEqual([whole, others], ['ListProducts OK 2', ['AddProducts OK 1']]);
      assert.match(cut, /^ListProducts CANCELLED .+ 1$/);
      assert.deepEqual(requests('grpcTooLate'), ['GetProduct the client canceled the call 1']);
    });

    it('has the metadata, and the line that a call was made from', () => {
      const metadata = ({ reqHeaders, resHeaders, resTrailers }) => ({ 'x-bin': reqHeaders['x-bin'], 'x-server': resHeaders['x-server'], bin: resHeaders['x-bin'], 'x-took': resTrailers?.['x-took'] });
      for (const source of ['grpc', 'inbound']) {
        const [first, none] = calls.filter((call) => call.source === source && caseOf(call) === 'grpcUnary');
        assert.deepEqual(metadata(first), { 'x-bin': 'AP8=', 'x-server': 'one', bin: 'AP8=', 'x-took': '3ms' }, source);
        assert.equal((none.resTrailers ?? none.resHeaders)['x-reason'], 'unknown', source);
      }
      for (const call of calls.filter((one) => one.source === 'grpc')) assert.match(call.stack[0].name, /^Shops\./, call.url);
    });
  });

  describe('with an error in netbridge, wherever that is', () => {
    let cli;
    let methods;
    let options;
    before(async () => {
      // The agent of this netbridge can be told to fail.
      const home = path.join(dir, 'faulty');
      for (const part of ['dist', 'ui', 'package.json']) await fs.promises.cp(path.join(ROOT, part), path.join(home, part), { recursive: true });
      cli = path.join(home, 'dist', 'cli.js');
      const woven = await alone([], { command: [...JVM, ...apps.weaver, path.join(home, 'dist', 'agents', 'java', 'netbridge-core.jar')] });
      assert.deepEqual([woven.stderr, woven.ended], ['', 'exit code 0']);
      methods = woven.stdout.trim().split('\n');
      assert.ok(methods.length > 400, String(methods.length));
      // They change nothing that the app sees, but have it look for one with each call, and wait.
      const rules = writeRules('faults.json', [
        { id: 'never', url: 'http://nowhere.test/*/a', response: { status: 200, headers: {}, body: '"' } },
        { id: 'late', url: '*Get', delayMs: 1 },
      ]);
      options = ['--mocks', rules];
    });

    it('makes its calls as ever', async () => {
      const names = write('methods.txt', methods.join('\n'));
      const CASES = ['Get', 'Post', 'Gzip', 'NotFound', 'Redirect', 'Refused', 'Upload', 'Head', 'Proxied', 'Password'];
      const of = (...clients) => clients.flatMap((client) => CASES.map((name) => client + name));
      const runs = [
        ['javax', ...of('url', 'ok'), 'okEnqueue', 'okWebSocket', 'secureUrl', 'secureOkHttp'],
        ['javax', ...of('hc4', 'hc5'), 'unseenApache5', 'secureApache4', 'secureApache5', 'httpServersPool', 'httpServersFails'],
        ['grpc', 'grpcUnary', 'grpcStreams', 'grpcRefused', 'grpcCancelled'],
        ['webflux5', ...of('web'), 'webBig', 'webElsewhere', 'webHttp2', 'webReactor', 'webCancelled', 'onNettyClient', 'onNettyDelayed', 'onNettyRefused', 'onNettyFails', 'onNettyPool'],
        ...VERTX.map((app) => [app, ...of('vertx'), 'vertxWeb', 'vertxElsewhere', 'vertxPipelining', 'vertxHttp2', 'vertxHttp2AtOnce', 'vertxWebSocket', 'onVertxClient', 'onVertxDelayed', 'onVertxFails', 'onVertxBus']),
        ['netty41', ...of('ahc', 'aws'), 'ahcFile', 'ahcCancelled', 'ahcClosedByTheServer', 'ahcWebSocket', 'awsAtTheSameTime', 'awsHttp2', 'awsCancelled', 'nettyPipelined', 'nettyHttp2', 'nettyGet'],
        ...(version >= 11 ? [['netty42', ...of('ahc'), 'ahcSecure', 'ahcSecureAtOnce', 'ahcSecureProxied', 'awsHttp2', 'awsPost']] : []),
        ...['micronaut4', 'micronaut5'].filter((app) => app in ON_NETTY).map((app) => [app, ...of('micronaut'), 'micronautAtTheSameTime', 'micronautCancelled', 'micronautClosedByTheServer', 'micronautInParts', 'micronautSecure', 'micronautTooSlowInAll']),
        ['javax', 'tomcat9Pool', 'tomcat9Async', 'tomcat9Fails', 'tomcat9Timer', 'tomcat9Chain', 'jetty9Dispatch', 'jetty9Fork', ...(version >= 11 ? ['jdkAsync', 'jdkWebSocket', 'jdkSecure', 'jdkBadRequests', ...of('jdk')] : [])],
      ];
      for (const { stdout, ended } of await Promise.all(runs.map(([app, ...cases]) => under(['Faults', names, '0', '1', ...cases], { app, options, cli, env: { NETBRIDGE_DEBUG: '' }, timeoutMs: 170_000 })))) {
        assert.equal(ended, 'exit code 0', stdout);
        assert.match(stdout, /^tried \d{3} methods, \d+ of them are not called in the cases\n$/);
      }
    });

    it('starts and ends as ever', async () => {
      const once = methods.filter((name) => /^(Agent\.(start|isTool)|End\.|End\$1|Terminal\.|Link\$\d|Link\.(connect|inBackground|dial|write|read|met|disconnect|close|<clinit>)|Rule\.listIn|(Lines|Call|Hook|Hooks|Its|Context|Servers|UrlConnections)\.<clinit>|(UrlConnections|Context)\.addTo|Weaver\.(add|transform|<init>))/.test(name));
      assert.ok(once.length >= 25, String(once));
      const wanted = await under(['Cases', 'urlGet'], { options, cli });
      await Promise.all([0, 1, 2, 3].map(async (nth) => {
        for (const name of once.filter((_, i) => i % 4 === nth)) {
          const { stdout, stderr, ended } = await under(['Cases', 'urlGet'], { env: { NETBRIDGE_FAULT: String(methods.indexOf(name) + 1), NETBRIDGE_DEBUG: '' }, options, cli });
          assert.deepEqual([stdout, stderr, ended], [wanted.stdout, wanted.stderr, 'exit code 0'], name);
        }
      }));
    });
  });

  it('names a client whose calls it can\'t see', async () => {
    const args = ['Cases', 'unseen*'];
    const plain = await alone(args);
    assert.equal(plain.stdout.match(/"route":"json"/g)?.length, 2, plain.stdout);
    const { calls, ...run } = await under(args, { look: async (nb) => assert.deepEqual(await nb.unseen(), ["Apache's async client"]) });
    assert.deepEqual([run, calls], [plain, []]);
  });

  it('is not harmed by a netbridge that is broken', async () => {
    const [agent, core] = ['netbridge-agent.jar', 'netbridge-core.jar'].map((name) => fs.readFileSync(path.join(ROOT, 'dist', 'agents', 'java', name)));
    const damages = { missing: undefined, empty: '', nonsense: 'PK, or not', cut: core.subarray(0, 20_000), another: agent };
    const plain = await alone(['Cases', 'urlGet']);
    await Promise.all(Object.entries(damages).map(async ([name, content]) => {
      const file = write(path.join('broken', name, 'netbridge-agent.jar'), agent);
      if (content !== undefined) write(path.join('broken', name, 'netbridge-core.jar'), content);
      const env = { JAVA_TOOL_OPTIONS: `-javaagent:${file}`, NETBRIDGE_PORT: '9', NETBRIDGE_TOKEN: 'x', NETBRIDGE_DEBUG: '' };
      assert.deepEqual(await alone(['Cases', 'urlGet'], { env }), plain, name);
    }));
  });

  const MOCKED = {
    javax: ['url', 'ok', 'ok-async', 'hc4', 'hc5', ...(version >= 11 ? ['jdk', 'jdk-async'] : [])],
    ...Object.fromEntries(WEBFLUX.map((app) => [app, ['web', 'reactor']])),
    ...Object.fromEntries(VERTX.map((app) => [app, ['vertx', 'vertx-http2', 'vertx-web']])),
    ...Object.fromEntries(Object.entries(ON_NETTY).map(([app, clients]) => [app, clients.filter((client) => client !== 'netty')])),
  };
  for (const [app, clients] of Object.entries(MOCKED)) it(`gets the answers that mock rules have, with ${clients.join(', ')} in ${app}`, async () => {
    // One for each: they run at the same time, and netbridge reads its file again when that changes.
    const file = writeRules(`mocks-${app}.json`, [
      { id: 'answer', url: '*/answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: { mocked: true } } },
      { id: 'nowhere', url: 'https://nowhere.test/*', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
      { id: 'refuse-late', url: '*/refuse?late*', fail: 'ECONNREFUSED', delayMs: 1500 },
      { id: 'refuse', url: '*/refuse*', fail: 'ECONNREFUSED' },
      { id: 'late', url: '*?late*', delayMs: 1500 },
      { id: 'moved', url: '*/gone*', response: { status: 302, headers: { location: '/json?after' }, body: '' } },
    ]);
    const { stdout, stderr, ended, calls } = await under(['Mocks', ...clients], { app, options: ['--mocks', file] });
    assert.deepEqual([stderr.replace(/^SLF4J.*\n/gm, ''), ended], ['', 'exit code 0']);
    const lines = stdout.trim().split('\n');
    const names = [...new Set(lines.map((line) => line.split(' ')[0]))];
    assert.deepEqual(names, clients);
    for (const name of names) {
      const isJdk = name.startsWith('jdk');
      const found = lines.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
      // The client of the JDK also tells which request it was, and that this was HTTP/1.1.
      const seen = (status, mock, url, body, at = url) => `[${[status, mock, url, ...(isJdk ? [at, 'HTTP_1_1'] : []), body].join(', ')}]`;
      const [HOST, NONE] = ['http://HOST', 'null'];
      // As the client does it with an answer that isn't from a mock rule. Apache's know the request as the app has made it.
      const moved = {
        hc4: seen(302, NONE, `${HOST}/gone?by=${name}`, ''),
        hc5: seen(200, NONE, `${HOST}/gone?by=${name}`, '{"route":"json","ok":true}'),
        aws: seen(302, NONE, `${HOST}/gone?by=${name}`, ''),
        micronaut: seen(200, NONE, `${HOST}/gone?by=${name}`, '{"route":"json","ok":true}'),
        web: seen(302, NONE, `${HOST}/gone?by=${name}`, ''),
        vertx: seen(302, NONE, `${HOST}/gone?by=${name}`, ''),
        'vertx-http2': seen(302, NONE, `${HOST}/gone?by=${name}`, ''),
        'vertx-web': seen(302, NONE, `${HOST}/gone?by=${name}`, NONE),
      }[name] ?? seen(200, NONE, `${HOST}/json?after`, '{"route":"json","ok":true}');
      const refused = found.filter((line) => line.startsWith('refuse'));
      for (const line of refused) assert.match(line, /^refuse(-late late| in time) [\w$]*Exception: .*\(ECONNREFUSED\)/, name);
      assert.match(found[5], /^too-late in time (SocketTimeoutException: |HttpTimeoutException: request timed out|(WebClientRequestException: .* < )?ReadTimeoutException: |NoStackTraceTimeoutException: The timeout period of 300ms |IOException: Read timed out |TimeoutException: Read timeout to HOST after 300 ms)/, name);
      assert.deepEqual(found.filter((line) => !refused.includes(line) && !line.startsWith('too-late')), [
        `answer in time ${seen(418, 'yes', `${HOST}/answer?by=${name}`, '{"mocked":true}')}`,
        `nowhere in time ${seen(200, NONE, `https://nowhere.test${/^vertx(-http2)?$/.test(name) ? ':443' : ''}/items?by=${name}`, 'here')}`,
        `late late ${seen(200, NONE, `${HOST}/echo?late&by=${name}`, '{"echoed":"sent"}')}`,
        `moved in time ${moved}`,
        `real in time ${seen(200, NONE, `${HOST}/echo?by=${name}`, '{"echoed":"sent"}')}`,
      ], name);
      const mocked = calls.filter((call) => new URL(call.url).searchParams.get('by') === name).map((call) => [pathOf(call), call.mocked, call.mockAction, call.status]);
      assert.deepEqual(mocked, [
        ['/answer', 'answer', 'response', 418],
        ['/items', 'nowhere', 'response', 200],
        ['/refuse', 'refuse', 'fail', undefined],
        ['/refuse', 'refuse-late', 'fail', undefined],
        ['/echo', 'late', 'delay', 200],
        ['/echo', 'late', 'delay', undefined],
        ['/gone', 'moved', 'response', 302],
        ['/echo', undefined, undefined, 200],
      ], name);
    }
  });

  it('ends the way it would without netbridge', async () => {
    const ways = {
      ByItself: [],
      WithACode: [],
      ByAnError: [],
      ByAnErrorInAThread: [],
      AtOnce: [],
      WithCallsAtTheEnd: ['at-the-end', 'times=2&at-the-very-end'],
      WithAFileToDelete: [],
      WithAThreadThatGoesOn: ['after-main'],
      WithACallThatGoesOn: ['goes-on'],
      WithACallNobodyWaitsFor: ['forgotten'],
      ...(!windows && { 'ByASignal TERM': [], 'ByASignal INT': [], 'ByASignal HUP': [], 'ByASignal KILL': [] }),
    };
    const queue = Object.entries(ways);
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [way, names] = next;
        const args = ['Ends', ...way.split(' ')];
        const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
        assert.deepEqual(run, plain, way);
        assert.deepEqual(calls.map(queryOf).sort(), ['before', ...names].sort(), way);
        for (const { url, status } of calls) assert.equal(status, 200, `${way} ${url}`);
        if (way === 'AtOnce') assert.equal(calls[0].resBody, '{"route":"json","ok":true}');
      }
    }));
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('nb-ends')), []);
  });

  it('can talk to netbridge itself, which is not a call to show or to mock', async () => {
    const mocks = writeRules('all.json', [{ id: 'all', url: '*', fail: 'ECONNREFUSED' }]);
    const { stdout, stderr, ended, calls } = await under(['Others', 'own'], { options: ['--mocks', mocks] });
    assert.deepEqual([stdout, stderr, ended, calls], ['[]\n[]\n', '', 'exit code 0', []]);
  });

  it('is captured when a script or program gives JAVA_TOOL_OPTIONS a value of its own', async () => {
    const [, ...args] = commandOf(['Others', 'asked']);
    const env = { ARGS: JSON.stringify(args), JAVA: java };
    write('start.cjs', `
      const env = { ...process.env, JAVA_TOOL_OPTIONS: '-Dshop.asked=yes' };
      require('child_process').spawn(process.env.JAVA, JSON.parse(process.env.ARGS), { env, stdio: 'inherit' });`);
    write('last.cjs', "require('child_process').spawn(process.env.JAVA, JSON.parse(process.env.ARGS), { stdio: 'inherit' });");
    const set = windows ? 'set JAVA_TOOL_OPTIONS=-Dshop.asked=yes&&' : 'JAVA_TOOL_OPTIONS=-Dshop.asked=yes';
    write('package.json', JSON.stringify({ private: true, scripts: { dev: `${set} node last.cjs` } }));
    const runs = await Promise.all([
      under([], { command: ['npm', 'run', 'dev'], env }),
      under([], { command: [process.execPath, 'start.cjs'], env }),
    ]);
    for (const { stdout, calls } of runs) {
      assert.match(stdout, /^yes \{"route":"json","ok":true\}$/m);
      // npm may look for a newer npm.
      assert.equal(calls.filter((call) => call.url.startsWith(origin.url)).length, 1);
    }
  });

  it('is captured without what Maven and Gradle do to build it', async () => {
    const mains = ['org.codehaus.plexus.classworlds.launcher.Launcher', 'org.gradle.wrapper.GradleWrapperMain', 'com.android.sdklib.tool.sdkmanager.SdkManagerCli'];
    const runs = await Promise.all(mains.map((main) => under([], { command: [...JVM, ...apps.javax, main] })));
    assert.deepEqual(runs.map(({ stderr, ended }) => [stderr, ended]), Array(3).fill(['', 'exit code 0']));
    assert.deepEqual(runs.map(({ calls }) => calls.map(queryOf)), [['by=app'], [], []]);
  });

  it('is captured when Java runs a source file', { skip: version < 11 && 'Java 11 is the first that does' }, async () => {
    const file = write('Once.java', [
      'public class Once {',
      '  public static void main(String[] args) throws Exception {',
      '    System.out.println(new java.net.URL(System.getenv("ORIGIN") + "/json").openStream().read());',
      '  }',
      '}',
    ].join('\n'));
    const command = [...JVM, file];
    const { calls, ...run } = await under([], { command });
    assert.deepEqual(run, await alone([], { command }));
    assert.deepEqual(calls.map(({ status, stack: [line] }) => [status, path.basename(line.file), line.line]), [[200, 'Once.java', 3]]);
  });

  for (const name of ["it's my folder", 'Bücher']) {
    it(`is captured by a netbridge in a folder that is called ${name}`, async () => {
      const home = path.join(dir, name);
      for (const part of ['dist', 'ui', 'package.json']) await fs.promises.cp(path.join(ROOT, part), path.join(home, part), { recursive: true });
      const { calls, ...run } = await under(['Cases', 'urlHead'], { cli: path.join(home, 'dist', 'cli.js') });
      assert.deepEqual(run, await alone(['Cases', 'urlHead']));
      assert.equal(calls.length, 1);
    });
  }

  it('can make many calls at the same time', async () => {
    const { stdout, stderr, calls } = await under(['Others', 'storm']);
    assert.deepEqual([stdout, stderr], ['300\n', '']);
    assert.equal(new Set(calls.map((call) => call.id)).size, 300);
    for (const { url, reqBody, resBody } of calls) {
      const body = `body ${new URL(url).searchParams.get('n')}`;
      assert.deepEqual([reqBody, resBody], [body, JSON.stringify({ echoed: body })]);
    }
  });

  it('has the error of the app in the list if a server says something odd', async () => {
    const answers = {
      more: 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok, and more',
      cut: 'HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nok',
      chunks: 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\nnonsense\r\n',
      nonsense: 'hello\r\n\r\n',
      switch: 'HTTP/1.1 101 Switching Protocols\r\nupgrade: other\r\n\r\n',
      silent: '',
    };
    const server = net.createServer((socket) => socket.on('error', () => {}).on('data', (data) => socket.end(answers[/^GET \/(\w+)/.exec(data)?.[1]])));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const args = ['Others', 'odd', String(server.address().port)];
      const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
      assert.deepEqual(run, plain);
      const last = (name) => calls.filter((call) => pathOf(call) === `/${name}`).pop();
      // Up to Java 26 the app isn't told that some of it is missing.
      const isTold = /^cut IOException: Premature EOF/m.test(plain.stdout);
      for (const name of ['more', 'cut']) assert.deepEqual([last(name).status, last(name).resBody, last(name).error], [200, 'ok', name === 'cut' && isTold ? 'IOException: Premature EOF' : undefined], name);
      for (const name of ['chunks', 'silent']) assert.ok(last(name).error || last(name).cancelled, name);
    } finally {
      server.close();
    }
  });

  it('has only the beginning of a long body in the list', async () => {
    const { stdout, stderr, calls } = await under(['Others', 'long', '300000'], { env: { NETBRIDGE_BODY_LIMIT: '2KB' } });
    const size = 300_000 + '{"echoed":""}'.length;
    assert.deepEqual([stdout, stderr], [`${size}\n`, '']);
    const [{ reqBody, reqBodyTruncated, reqBodySize, resBody, resBodyTruncated, resBodySize }] = calls;
    assert.deepEqual([reqBody.length, reqBodyTruncated, reqBodySize], [2048, true, 300_000]);
    assert.deepEqual([resBody.length, resBodyTruncated, resBodySize], [2048, true, size]);
  });

  describe('under a netbridge that is slow', { concurrency: true }, () => {
    const started = [];
    after(() => {
      for (const { child, collector } of started) {
        child.kill();
        collector.close();
      }
    });

    /** Start an app that makes a call, two more after `goOn()`, and then stays until `end()`. `line()` waits for the next line that it prints. */
    async function start(options, { what = 'slow', size = 1, option, env } = {}) {
      const collector = await startSlowCollector({ rules: [{ id: 'r', enabled: true, method: '', url: '*mocked', fail: 'by a rule' }], ...options });
      const own = { JAVA_TOOL_OPTIONS: javaOptions(AGENT, option), NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' };
      const [file, ...args] = commandOf(['Others', what, String(size)]);
      const child = spawn(file, args, { cwd: dir, env: { ...process.env, ...envOf(own), ...env }, stdio: 'pipe' });
      const printed = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (printed[name] += text.replaceAll('\r', '')));
      const ended = new Promise((resolve) => child.on('close', resolve));
      started.push({ child, collector });
      let count = 0;
      return {
        collector,
        async line() {
          const at = count++;
          return waitFor(() => printed.stdout.split('\n').slice(0, -1)[at], { timeoutMs: 60_000, label: `line ${at} of ${JSON.stringify(printed)}` });
        },
        goOn: () => child.stdin.write('\n'),
        async end() {
          child.stdin.end('\n');
          assert.deepEqual([await ended, same(printed.stderr)], [0, '']);
          assert.deepEqual(collector.told.filter((message) => message.isEarly), [], 'it is told nothing before it has said what it is');
        },
        /** How each call ended, of those that the collector knows about. */
        calls() {
          const { told } = collector;
          const last = (id) => told.filter((message) => message.id === id).pop().phase;
          return told.filter((message) => message.phase === 'start').map(({ id, url }) => `${new URL(url).search.slice(1)} ${last(id)}`);
        },
      };
    }

    it('has its mock rules from the first call on', async () => {
      const app = await start({ after: 400 }); // it waits for two seconds
      assert.match(await app.line(), /by a rule/);
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), ['mocked error', 'two end', 'three end']);
    });

    for (const [what, how] of [['slow', ''], ['slowThenHalted', ', also when the app halts']]) {
      it(`waits for them once, and tells of its calls as soon as it can${how}`, async () => {
        const app = await start({}, { what });
        assert.equal(await app.line(), '200');
        app.goOn();
        assert.equal(await app.line(), '200 200 at once');
        setTimeout(app.collector.answer, 500);
        await app.end();
        assert.deepEqual(app.calls(), ['mocked end', 'two end', 'three end']);
      });
    }

    it('ends by itself if there is never an answer', async () => {
      const app = await start();
      await app.line();
      app.goOn();
      await app.line();
      await app.end();
      assert.deepEqual(app.calls(), []);
    });

    it('reaches the backend when nobody is there who could answer for that', async () => {
      const app = await start({ after: 1, rules: [{ id: 'r', enabled: true, method: '', url: '*two', response: { status: 418 } }] });
      assert.equal(await app.line(), '200');
      app.collector.refuse();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await app.end();
      assert.deepEqual(app.calls(), ['mocked end', 'two end', 'three end']);
      assert.deepEqual(app.collector.told.filter((message) => message.mocked), []);
    });

    it('is not held up when nobody takes in what it tells', async () => {
      const app = await start({ after: 1 }, { size: 3_000_000, env: { NETBRIDGE_BODY_LIMIT: '4000000' } });
      assert.match(await app.line(), /by a rule/);
      app.collector.pause();
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      await sleep(2500);
      app.collector.resume();
      await waitFor(() => app.calls().includes('three end'), { label: 'all that there was to tell' });
      await app.end();
      assert.deepEqual(app.calls(), ['mocked error', 'two end', 'three end']);
    });

    it('leaves an app with little memory what it needs', async () => {
      const app = await start({ after: 1 }, { what: 'backlog', option: '-Xmx32m' });
      assert.match(await app.line(), /by a rule/);
      app.collector.pause();
      app.goOn();
      assert.equal(await app.line(), '300');
      app.collector.resume();
      await app.end();
    });
  });

  it('is still interrupted after a mock rule has held it back', async () => {
    const mocks = writeRules('held.json', [{ id: 'h', url: '*held', delayMs: 300 }]);
    const { stdout, stderr, calls } = await under(['Others', 'interrupted'], { options: ['--mocks', mocks] });
    assert.deepEqual([stdout, stderr], ['200 true\n', '']);
    assert.deepEqual(calls.map(({ status, mockAction, durationMs }) => [status, mockAction, durationMs >= 290]), [[200, 'delay', true]]);
  });

  it('goes on without netbridge when that is gone, and without its mock rules', async () => {
    const mocks = writeRules('gone.json', [{ id: 'm', url: '*mocked', response: { status: 418, headers: {}, body: '' } }]);
    const seen = () => (fs.existsSync(path.join(dir, 'told')) ? fs.readFileSync(path.join(dir, 'told'), 'utf8') : '');
    // Windows ends what a program started along with it, unless that is detached.
    const start = `require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'ignore' })`;
    const nb = await runCli({ args: ['--mocks', mocks], command: [process.execPath, '-e', start, ...commandOf(['Others', 'goesOn'])], env: envOf(), cwd: dir });
    await waitFor(() => seen() === '418\n', { label: 'the first call', timeoutMs: 30_000 });
    nb.child.kill('SIGKILL');
    await nb.exited;
    await sleep(50);
    write('gone', '');
    await waitFor(() => seen().endsWith('at once\n'), { label: 'the calls after it' });
    assert.equal(seen(), '418\n200 200 200 200 200\nat once\n');
    await nb.stop();
  });
});

describe('JAVA_TOOL_OPTIONS', () => {
  const [ours, older] = ['new', 'old'].map((name) => `-javaagent:${path.join('/', name, 'agents', 'java', 'netbridge-agent.jar')}`);

  it('has netbridge in front of what there is', () => {
    assert.equal(javaOptions(ours), ours);
    assert.equal(javaOptions(ours, '-Xmx1g  -Dname="my app"'), `${ours} -Xmx1g  -Dname="my app"`);
  });

  it('has only the innermost netbridge', () => {
    assert.equal(javaOptions(ours, `-Xmx1g ${older}`), `${ours} -Xmx1g`);
    assert.equal(javaOptions(undefined, `${older} -Xmx1g`), '-Xmx1g');
    assert.equal(javaOptions(undefined, older), undefined);
    assert.equal(hasJavaAgent(`-Xmx1g ${older}`), true);
    assert.equal(hasJavaAgent('-javaagent:/own/agent.jar'), false);
  });

  it('stays as it is if netbridge was built without the agent, or is in a folder that can not be in there', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-options-'));
    try {
      assert.equal(javaAgent(home), undefined);
      // The JVM takes what comes after it for the agent's options.
      const [plain, odd] = ['plain', 'o=dd'].map((name) => path.join(home, name));
      for (const dist of [plain, odd]) {
        fs.mkdirSync(path.join(dist, 'agents', 'java'), { recursive: true });
        for (const name of ['agent', 'core']) fs.writeFileSync(path.join(dist, 'agents', 'java', `netbridge-${name}.jar`), '');
      }
      assert.equal(javaAgent(plain), `-javaagent:${path.join(plain, 'agents', 'java', 'netbridge-agent.jar')}`);
      assert.equal(javaAgent(odd), undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
