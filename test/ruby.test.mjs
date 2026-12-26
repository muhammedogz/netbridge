/**
 * Apps on Ruby. They must not notice netbridge, and their calls have to be in
 * the list, each under the request it was made for. Without a Ruby on this
 * machine the tests are left out, and without a gem those for it. The one that
 * NETBRIDGE_TEST_RUBY names has to have all of them, see ci.yml.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { startHttp2Origin } from './http2-origin.mjs';
import { FIXTURES, ROOT, runCli, settled, sleep, startOrigin, startSlowCollector, waitFor } from './helpers.mjs';

const { grpcCodeName } = createRequire(import.meta.url)('../dist/grpc.js');
const windows = process.platform === 'win32';
const given = process.env.NETBRIDGE_TEST_RUBY;

function findRuby() {
  const command = given ?? 'ruby';
  const code = 'puts RUBY_ENGINE, RUBY_VERSION, Gem::Specification.map(&:name).uniq';
  const [engine, version, ...gems] = (spawnSync(command, ['-e', code], { encoding: 'utf8' }).stdout ?? '').trim().split(/\r?\n/);
  const [major, minor] = (version ?? '0.0').split('.').map(Number);
  return engine === 'ruby' && major * 100 + minor >= 207 ? { command, version: major * 100 + minor, gems } : undefined;
}

const ruby = findRuby();
const has = (gem) => ruby?.gems.includes(gem) ?? false;
const fixture = (name) => path.join(FIXTURES, 'ruby', name);
const CASES = fixture('cases.rb');
const SOURCE = fs.readFileSync(CASES, 'utf8').split(/\r?\n/);
const AGENT = path.join(ROOT, 'dist', 'agents', 'ruby', '_netbridge.rb');

/** Text without what is different each time. Up to Ruby 3.3 a backtrace has the lines of ours that a `require` goes through. */
const same = (text) =>
  text.replaceAll('\r\n', '\n').replace(/^.*<internal:netbridge\/.*\n/gm, '').replace(/0x[0-9a-f]+/gi, '0x').replace(/\bpid=\d+/g, 'pid=');

/**
 * A port for a server that is started next. The system gives none of these to
 * anyone who asks for any port, which other tests do hundreds of times. And as
 * the server needs a while to take it, no port is given out twice, nor by two
 * runs of these tests that are started together.
 */
let nextPort = 20_000 + (process.pid % 1000) * 10;
const freePort = () =>
  new Promise((resolve) => {
    const port = nextPort++;
    const server = net.createServer().on('error', () => resolve(freePort()));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });

describe('an app on Ruby', { skip: !ruby && !given && 'not installed', concurrency: 3 }, () => {
  let origin;
  let origin2;
  let dir;
  before(async () => {
    assert.ok(ruby, `${given} is no Ruby that netbridge works with`);
    // Not all of them are there for each version, or for Windows.
    const wanted = ['concurrent-ruby', 'faraday', 'grpc', 'httparty', 'net-http-persistent', 'puma', 'railties', 'rest-client', 'sinatra', 'webrick'];
    if (!windows) wanted.push('curb', 'typhoeus');
    if (!windows && ruby.version >= 303) wanted.push('falcon');
    if (!windows && ruby.version < 400) wanted.push('unicorn');
    if (given) assert.deepEqual(wanted.filter((gem) => !has(gem)), [], 'missing gems');
    [origin, origin2] = await Promise.all([startOrigin(), startHttp2Origin()]);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-ruby-'));
  });
  after(async () => {
    await origin?.close();
    origin2?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const write = (name, text) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  // What gRPC logs is another matter each time.
  const envOf = (env) => ({ ORIGIN: origin.url, ORIGIN2: origin2.url, LANG: 'C.UTF-8', GRPC_VERBOSITY: 'NONE', ...env });

  /** Run Ruby to its end, without netbridge. */
  async function alone(args, { env, cwd = dir } = {}) {
    const child = spawn(ruby.command, args, { cwd, env: { ...process.env, ...envOf(env) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (run[name] += text));
    const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)));
    return { stdout: same(run.stdout), stderr: same(run.stderr), ended: signal ?? `exit code ${code}` };
  }

  /** The same under netbridge, with the calls it has in the end. `look` gets it before it stops. */
  async function under(args, { env, cwd = dir, options = [], command = [ruby.command, ...args], cli, timeoutMs = 100_000, look } = {}) {
    const nb = await runCli({ args: ['--keep-open', ...options], command, env: envOf(env), cwd, cli });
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

  describe('that calls others in many ways', () => {
    let calls;
    let seen;
    const JSON_ = 'GET /json > 200 OK {"route":"json","ok":true}';
    const GZIP = 'GET /gzip > 200 OK {"route":"gzip","compressed":true}';
    const TERSE = 'GET /terse > 200 {"route":"terse"}';
    // Newer versions of libcurl don't tell of the body if they follow a redirect.
    const MOVED = /^GET \/moved > 302 Found( it is somewhere else)?$/;
    const SHOP = 'POST /shop.v1.Shop';
    const SHOE = '{"id":"7","name":"Shoe ü","price":{"cents":"9007199254740993","currency":"EUR"},"tags":["new","red"],"kind":"SHOE","weight":0.5,"image":"AP8=","sizes":{"m":3}}';
    const TWO = '[{"id":"1"},{"id":"2"}]';
    const echo = (body) => `POST /echo ${body} > 200 OK ${JSON.stringify({ echoed: body })}`;
    /** The same call by a client that doesn't tell what the server says to its status. */
    const plain = (call) => call.replace(/(> \d+)( (OK|Not Found))/, '$1');
    const ofAsync = (call) => (ruby.version >= 300 ? call : plain(call));
    // The calls of each case of cases.rb: what was sent, and what came of it.
    const EXPECTED = {
      get_response: [JSON_],
      one_connection: [echo('one'), echo('two')],
      by_hand: [GZIP],
      in_chunks: [echo('from a stream')],
      with_a_length: [echo('from a file')],
      a_form: [echo('a=%C3%BC&b=1&b=2')],
      piece_by_piece: ['GET /big > 200 OK b'],
      only_the_head: ['HEAD /json > 200 OK'],
      open_uri: [JSON_],
      not_found: ['GET /nowhere > 404 Not Found'],
      refused: ['GET / > refused'],
      closed_by_the_server: ['POST /boom > EOFError: end of file reached'],
      closed_twice: Array(2).fill('GET /boom > EOFError: end of file reached'),
      given_up: ['GET /big > 200 OK b cancelled'],
      // On a busy machine that can be before the status comes.
      too_slow: [/^POST \/slow > (200 OK )?Net::ReadTimeout$/],
      out_of_time: [/^POST \/slow > (200 OK )?Timeout::Error: execution expired$/],
      out_of_time_with_a_piece: [/^GET \/slow > (200 OK )?Timeout::Error: execution expired$/],
      no_such_file: [],
      faraday_post: [echo('{"a":[1,"ü"]}')],
      faraday_refused: ['GET / > refused'],
      httparty_get: [GZIP],
      rest_client_post: [echo('a=1')],
      persistent: [GZIP, JSON_],
      excon: [JSON_, echo('ü'), echo('from a stream'), 'HEAD /json > 200 OK', JSON_, GZIP, 'GET /big > 200 OK b'],
      excon_fails: [
        ...Array(3).fill('GET /boom > EOFError'),
        /^GET \/slow > (200 OK )?Excon::Error::Timeout: request timeout reached$/,
        /^POST \/slow > (200 OK )?Timeout::Error: execution expired$/,
        'GET /nowhere > 404 Not Found',
        'GET /big > 200 OK b cancelled',
      ],
      // These two wait for a socket that can be written to, and on Windows one that was refused isn't.
      excon_refused: [windows ? 'GET / > Excon::Error::Timeout: connect_write timeout reached' : 'GET / > refused'],
      excon_unix: [/^GET .*\/s:\/info > 200 OK hi$/],
      http_rb: [JSON_, echo('{"a":"ü"}'), echo('a=%C3%BC'), echo('from a stream'), 'HEAD /json > 200 OK', 'GET /big > 200 OK b', GZIP],
      http_rb_upload: [/^POST \/echo x+ > 200 OK {"echoed":"x+$/],
      http_rb_refused: ['GET / > refused'],
      http_rb_fails: [
        /^GET \/boom > HTTP::\w+Error: couldn't read response headers$/,
        /^POST \/slow > (200 OK )?HTTP::TimeoutError: Read timed out after 0.03 seconds$/,
        /^GET \/slow > (200 OK )?HTTP::TimeoutError: Timed out after using the allocated 0.2 seconds$/,
        /^POST \/slow > (200 OK )?Timeout::Error: execution expired$/,
        'GET /big > 200 OK b cancelled',
      ],
      httpclient: [JSON_, echo('ü'), echo('a=%C3%BC&b=2'), echo('from a file'), 'HEAD /json > 200 OK', 'GET /big > 200 OK b', GZIP],
      httpclient_refused: ['GET / > refused'],
      httpclient_fails: [
        ...Array(2).fill('POST /boom > EOFError: end of file reached'),
        /^POST \/slow > (200 OK )?HTTPClient::ReceiveTimeoutError: execution expired$/,
        /^POST \/slow > (200 OK )?Timeout::Error: execution expired$/,
        'GET /big > 200 OK b cancelled',
      ],
      // httpx doesn't tell what is behind the status.
      httpx: [
        plain(JSON_), ...['{"a":"ü"}', 'a=%C3%BC', 'from a stream'].map((body) => plain(echo(body))),
        'HEAD /json > 200', plain(GZIP), plain(GZIP), 'GET /big > 200 b',
      ],
      httpx_refused: [windows ? 'GET / > HTTPX::ConnectTimeoutError: timed out while waiting on select' : 'GET / > refused'],
      httpx_fails: [
        ...Array(3).fill('GET /boom > EOFError: descriptor closed'),
        /^POST \/slow > (200 )?HTTPX::ReadTimeoutError: Timed out after 0.05 seconds$/,
        /^POST \/slow > (200 )?Timeout::Error: execution expired$/,
        /^GET \/slow > (200 )?Timeout::Error: execution expired$/,
        'GET /nowhere > 404',
        'GET /big > 200 b cancelled',
      ],
      httpx_http2: [
        'GET /json > 200 {"from":"origin"}', 'GET /gzip > 200 unpacked', 'POST /echo ab > 201 ["POST","7","ab"]',
        /^POST \/refused > HTTPX::Connection::HTTP2::RstStreamError: stream \d+ closed with error: internal_error$/,
        /^POST \/half > 200 half HTTPX::Connection::HTTP2::RstStreamError: stream \d+ closed with error: internal_error$/,
        /^GET \/drip > (200 [drop ]*)?HTTPX::ReadTimeoutError: Timed out after 0.05 seconds$/,
      ],
      async_http: [JSON_, echo('a body'), echo('from a stream'), 'HEAD /json > 200 OK', GZIP, GZIP, 'GET /big > 200 OK b'].map(ofAsync),
      async_http_refused: ['GET / > refused'],
      async_http_fails: [
        ...Array(3).fill(/^GET \/boom > EOFError/),
        /^POST \/boom sent > EOFError/,
        /^GET \/slow > (200 (OK )?)?Async::TimeoutError: execution expired$/,
        ofAsync('GET /nowhere > 404 Not Found'),
        ...Array(2).fill(ofAsync('GET /big > 200 OK b cancelled')),
      ],
      async_http_http2: [
        ...Array(2).fill('GET /json > 200 {"from":"origin"}'), 'POST /echo ab > 201 ["POST","7","ab"]', 'GET /trailers > 200 with trailers',
        /^POST \/refused > Protocol::HTTP/,
        /^POST \/half > 200 half/,
      ],
      typhoeus: [
        JSON_, JSON_, echo('a=%C3%BC'), echo('ü').replace('POST', 'PUT'), 'HEAD /json > 200 OK', MOVED, JSON_, GZIP, GZIP,
        'GET /big > 200 OK b',
      ],
      // The words for it aren't the same in each version of libcurl.
      typhoeus_refused: [/^GET \/ > couldnt_connect: \w/],
      typhoeus_fails: [
        'GET /boom > got_nothing: Server returned nothing (no headers, no data)',
        /^POST \/slow > (200 OK )?operation_timedout: Timeout was reached$/,
        /^POST \/slow > (200 OK )?Timeout::Error: execution expired$/,
        'GET /nowhere > 404 Not Found',
        'GET /big > 200 OK b RuntimeError: a bug of the app',
        'GET /big > 200 OK b cancelled',
      ],
      typhoeus_http2: [
        'GET /json > 200 {"from":"origin"}', 'POST /echo ab > 201 ["POST","7","ab"]', 'GET /trailers > 200 with trailers',
        /^POST \/refused > \w+: /,
        /^POST \/half > 200 half \w+: /,
      ],
      curb: [
        JSON_, JSON_, echo('a=b'), echo('ü').replace('POST', 'PUT'), echo('one&two'), 'HEAD /json > 200 OK', MOVED, JSON_, GZIP, GZIP,
        'GET /big > 200 OK b',
      ],
      curb_refused: [/^GET \/ > (refused|Curl::Err::ConnectionFailedError: \w.*)$/],
      curb_fails: [
        /^GET \/boom > Curl::Err::GotNothingError: /,
        /^POST \/slow > (200 OK )?Curl::Err::TimeoutError: /,
        ...(ruby.version < 300 ? [] : [/^POST \/slow > (200 OK )?Timeout::Error: execution expired$/]),
        'GET /nowhere > 404 Not Found',
        ...Array(2).fill(/^GET \/big > 200 OK b /),
      ],
      curb_http2: [
        'GET /json > 200 {"from":"origin"}', 'POST /echo ab > 201 ["POST","7","ab"]', 'GET /trailers > 200 with trailers',
        /^POST \/refused > Curl::Err::/,
        /^POST \/half > 200 half Curl::Err::/,
      ],
      in_threads: [JSON_, JSON_],
      in_an_enumerator: [JSON_],
      in_a_pool: [JSON_],
      in_tasks: [JSON_, JSON_],
      in_a_ractor: [JSON_],
      puma: [GZIP, JSON_, JSON_, TERSE],
      webrick: [JSON_, TERSE],
      sinatra: [JSON_],
      sinatra_alone: [JSON_],
      rails: [JSON_],
      falcon: [JSON_, JSON_, TERSE],
      grpc: [
        `${SHOP}/GetProduct {"id":"7"} > 200 OK ${SHOE}`,
        `${SHOP}/GetProduct {"id":"none"} > 200 NOT_FOUND no such product: ü`,
        `${SHOP}/GetProduct {"id":"oops"} > 200 UNKNOWN RuntimeError: a bug of the server`,
        `${SHOP}/ListProducts {} > 200 OK ${TWO}`,
        `${SHOP}/AddProducts ${TWO} > 200 OK {"count":2}`,
        `${SHOP}/Chat ${TWO} > 200 OK ${TWO}`,
        `${SHOP}/Chat > 200 OK`,
      ],
      grpc_half_way: [
        ...Array(3).fill(`${SHOP}/ListProducts {"id":"endless"} > 200 CANCELLED [{"id":"1"}] cancelled`),
        `${SHOP}/AddProducts [{"id":"1"}] > KeyError: a bug of the app`,
        /^POST .shop.v1.Shop.GetProduct > NoMethodError: undefined method .encode'/,
        `${SHOP}/GetProduct {"id":"late"} > DEADLINE_EXCEEDED Deadline Exceeded`,
      ],
      grpc_refused: [
        `${SHOP}/GetProduct {"id":"7"} > UNAVAILABLE refused`,
        `${SHOP}/ListProducts {"id":"8"} > UNAVAILABLE refused`,
        // The messages may have got as far as the queue.
        /^POST .shop.v1.Shop.AddProducts (\[{"id":"9"}\] )?> UNAVAILABLE refused$/,
        /^POST .shop.v1.Shop.Chat (\[{"id":"10"}\] )?> UNAVAILABLE refused$/,
        `${SHOP}/GetProduct {} > ArgumentError: 'X-Upper' is an invalid header key, must match [a-z0-9-_.]+`,
        `${SHOP}/GetProduct > RuntimeError: closed!`,
      ],
    };
    // The url of a gRPC call has no room for the name of its case. But no two of them are at the same line.
    const caseOf = ({ source, url, stack }) => {
      if (source !== 'grpc') return source === 'inbound' ? null : new URL(url).searchParams.get('case');
      return SOURCE.slice(0, stack[0].line).findLast((text) => text.startsWith('a_case ')).match(/def (\w+)/)[1];
    };
    const told = ({ method, url, reqBody, status, statusText, grpc, resBody, cancelled, error }) => {
      const how = /refused|failed to connect/i.test(error) ? 'refused' : error;
      // With some versions of the gem there is a message even if all is well.
      const said = grpc ? [status, grpcCodeName(grpc.code), !error && grpc.code !== 0 && grpc.message] : [status, statusText];
      const answer = resBody?.replace(/^(x+|b+)$/, (all) => all[0]);
      return [method, new URL(url).pathname, reqBody, '>', ...said, answer === 'x' ? '' : answer, cancelled && 'cancelled', how].filter(Boolean).join(' ');
    };

    before(async () => {
      const [plain, run] = await Promise.all([alone([CASES], { cwd: ROOT }), under([CASES], { cwd: ROOT })]);
      calls = run.calls;
      seen = { plain, run: { ...run, calls: undefined } };
    });

    it('sees nothing of netbridge', () => {
      assert.deepEqual(seen.run, { ...seen.plain, calls: undefined });
      assert.equal(seen.plain.ended, 'exit code 0');
    });

    it('has each call in the list', () => {
      const names = seen.plain.stdout.trim().split('\n').map((line) => line.split(' ')[0]);
      assert.deepEqual(names.filter((name) => !(name in EXPECTED)), []);
      assert.ok(names.length >= 19, seen.plain.stdout);
      for (const name of names) {
        // What a gRPC server calls is looked at below.
        const found = calls.filter((call) => caseOf(call) === name && (call.source === 'grpc') === name.startsWith('grpc')).map(told);
        const missing = EXPECTED[name].filter((wanted) => {
          const i = wanted instanceof RegExp ? found.findIndex((one) => wanted.test(one)) : found.indexOf(wanted);
          if (i >= 0) found.splice(i, 1);
          return i < 0;
        });
        assert.deepEqual({ missing, others: found }, { missing: [], others: [] }, name);
      }
    });

    it('has the line that each call was made from', () => {
      for (const call of calls.filter(caseOf)) {
        const [{ file, line, name }] = call.stack;
        assert.equal(file, 'test/fixtures/ruby/cases.rb');
        assert.match(SOURCE[line - 1], /Net::HTTP|session|http\.|URI\.open|Faraday|HTTParty|RestClient|Excon|connection\.|HTTP\b|http|client\.|HTTPClient|hasty|HTTPX|Typhoeus|hydra\.|big\.|buggy\.|enough\.|Curl|easy\.|multi\.|over\[|shop\.|call\.|begun\./, `${call.url} is from line ${line}`);
        if (call.parentId) continue;
        const first = SOURCE.findIndex((text) => new RegExp(`^a_case .*def ${caseOf(call)}\\(`).test(text));
        const end = SOURCE.indexOf('end', first);
        assert.ok(line - 1 > first && line - 1 < end, `${call.url} is from line ${line}`);
        assert.equal(name, caseOf(call));
      }
    });

    it('knows which calls went over HTTP/2', () => {
      for (const call of calls.filter((one) => one.source !== 'grpc' && caseOf(one))) assert.equal(call.http2 ?? false, caseOf(call).endsWith('http2'), call.url);
    });

    it('has the calls of a server under the request they were made for', () => {
      const wanted = {
        puma: { '/now?in=puma': ['/json'], '/later?in=puma': ['/json', '/terse'], '/in-a-thread?in=puma': ['/gzip'] },
        webrick: { '/now?in=webrick': ['/json'], '/later?in=webrick': ['/terse'] },
        sinatra: { '/users/a%20b?in=sinatra': ['/json'] },
        sinatra_alone: { '/?in=sinatra_alone': ['/json'] },
        rails: { '/orders/7?in=rails': ['/json'] },
        falcon: { '/now?in=falcon': ['/json'], '/later?in=falcon': ['/json', '/terse'] },
      };
      for (const [name, requests] of Object.entries(wanted)) {
        if (!calls.some((call) => caseOf(call) === name)) continue;
        for (const [target, paths] of Object.entries(requests)) {
          const [request, ...others] = calls.filter((call) => call.source === 'inbound' && call.url.endsWith(target));
          assert.ok(request && others.length === 0, `${target}: ${others.length}`);
          assert.deepEqual([request.state, request.status, request.method], ['done', 200, 'GET'], target);
          const made = calls.filter((call) => call.parentId === request.id);
          assert.deepEqual(made.map(pathOf), paths, target);
          assert.ok(made.every((call) => caseOf(call) === name));
          if (name === 'puma') assert.deepEqual([request.reqHeaders.accept, request.resHeaders['content-type']], ['*/*', 'text/plain']);
        }
      }
    });

    it('has the calls of a gRPC server under the request they were made for', { skip: !has('grpc') && 'not installed' }, () => {
      const requests = (name) => calls
        .filter((call) => call.source === 'inbound' && call.reqHeaders['x-case'] === name)
        .map(({ id, url, grpc, error }) => {
          const made = calls.filter((call) => call.parentId === id).map(pathOf);
          return [new URL(url).pathname.split('/').pop(), grpc ? grpcCodeName(grpc.code) : error, ...made].join(' ');
        });
      const products = ['OK', 'NOT_FOUND', 'UNKNOWN'].map((code) => `GetProduct ${code} /json`);
      assert.deepEqual(requests('grpc'), [...products, 'ListProducts OK /terse /terse', 'AddProducts OK /gzip']);
      // The server hears of it at some time that nobody waits for it anymore.
      const cut = requests('grpc_half_way').sort();
      const gone = 'closed before the response was complete';
      assert.equal(cut.length, 5, cut.join('\n'));
      assert.match(cut[0], /^AddProducts .+ \/gzip$/);
      assert.equal(cut[1], `GetProduct ${gone} /json`);
      for (const list of cut.slice(2)) assert.match(list, new RegExp(`^ListProducts ${gone}( /terse){1,2}$`));
      const portsOf = (source) => calls.filter((call) => call.source === source && call.reqHeaders['x-case'] === 'grpc').map((call) => new URL(call.url).port);
      assert.equal(new Set([...portsOf('grpc'), ...portsOf('inbound')]).size, 1);
    });

    it('has the metadata of gRPC calls', { skip: !has('grpc') && 'not installed' }, () => {
      const metadata = ({ reqHeaders, resHeaders, resTrailers }) => ({ 'x-bin': reqHeaders['x-bin'], resHeaders, resTrailers });
      const wanted = { 'x-bin': 'AP8=', resHeaders: { 'x-server': 'one', 'x-bin': 'AP8=' }, resTrailers: { 'x-took': '3ms' } };
      for (const source of ['grpc', 'inbound']) {
        const [first, missing] = calls.filter((call) => call.source === source && call.reqHeaders['x-case'] === 'grpc');
        assert.deepEqual(metadata(first), wanted, source);
        assert.deepEqual(missing.resTrailers, { 'x-reason': 'unknown' }, source);
      }
    });
  });

  it('has the names of fields even if there was too much to tell before', { skip: !has('grpc') && 'not installed' }, async () => {
    const file = write('too_much.rb', `
$LOAD_PATH.push(ARGV[0])
require 'shop_services_pb'
link = NetbridgeAgent::Link
shop = Shop::V1::Shop::Stub.new('127.0.0.1:9', :this_channel_is_insecure)
link.rules # which connects
[3 * link::MAX_UNSENT, 0].each do |waiting|
  link.current.instance_variable_set(:@waiting, waiting)
  shop.get_product(Shop::V1::ProductRequest.new(id: '7'))
rescue GRPC::Unavailable => error
  puts error.class
end
`);
    const { stdout, stderr, calls } = await under([file, path.join(FIXTURES, 'ruby')]);
    assert.deepEqual([stdout, stderr], ['GRPC::Unavailable\nGRPC::Unavailable\n', '']);
    assert.deepEqual(calls.map((call) => call.reqBody), ['{"id":"7"}'], 'of the first one nothing is told');
  });

  it('has the line of the app for a call that a gem makes, if that can be found', async () => {
    write('gems/sdk-1.2.3/lib/sdk.rb', `
require 'net/http'
module Sdk
  def self.here(url) Net::HTTP.get(url) end
  def self.in_a_fiber(url) Enumerator.new { |all| all << here(url) }.next end
  def self.in_two(url) Enumerator.new { |all| all << in_a_fiber(url) }.next end
  def self.in_a_thread(url) Thread.new { here(url) }.value end
end
`);
    const file = write('with_a_gem.rb', `
require_relative 'gems/sdk-1.2.3/lib/sdk'
def ask(how) Sdk.public_send(how, URI("#{ENV['ORIGIN']}/json?#{how}")) end
%i[here in_a_fiber in_two in_a_thread].each { |how| ask(how) }
`);
    const { calls, ...run } = await under([file]);
    assert.deepEqual(run, { stdout: '', stderr: '', ended: 'exit code 0' });
    const lines = ({ stack }) => stack.map(({ file, line, name = '' }) => `${path.basename(file)}:${line} ${name}`).join(' < ');
    const own = 'with_a_gem.rb:3 ask < with_a_gem.rb:4 ';
    const guest = `sdk.rb:4 ${ruby.version >= 304 ? 'Sdk.here' : 'here'}`;
    // A fiber can only be asked from Ruby 3.1 on.
    const inFiber = ruby.version >= 301 ? own : guest;
    assert.deepEqual(calls.map((call) => `${queryOf(call)}: ${lines(call)}`), [`here: ${own}`, `in_a_fiber: ${inFiber}`, `in_two: ${inFiber}`, `in_a_thread: ${guest}`]);
  });

  it('is told of a client whose calls are not in the list, once it uses that', async () => {
    write('unseen/lib/patron.rb', `
module Patron
  class Session
    def get(url) build_request(:get, url, headers: { 'a' => 1 }) { 'block' } end
    def put(url) build_request(:put, { url => 1 }) end
    private

    def build_request(action, url, headers: nil) [action, url, headers, block_given? && yield] end
  end
end
`);
    write('unseen/lib/em-http.rb', `
module EventMachine
  class HttpConnection
    def setup_request(method, options = {}, redirects = 0) raise(ArgumentError, "no #{method} #{options}") end
  end
end
`);
    write('unseen/lib/net-http2.rb', 'module NetHttp2; class Client; def ensure_open() end; end; end');
    const file = write('unseen/app.rb', `
%w[patron em-http net-http2].each { |name| require name }
session = Patron::Session.new
p session.get('x'), session.put('y'), session.respond_to?(:build_request)
2.times do
  EventMachine::HttpConnection.new.setup_request(:get, path: '/')
rescue ArgumentError => error
  puts error.message, error.backtrace_locations.last.lineno
end
`);
    const args = ['-I', path.join(path.dirname(file), 'lib'), file];
    const plain = await alone(args);
    const { calls, ...run } = await under(args, { look: async (nb) => assert.deepEqual(await nb.unseen(), ['Patron', 'em-http-request']) });
    assert.deepEqual([run, calls], [plain, []]);
    assert.deepEqual([plain.stderr, plain.stdout.split('\n').length], ['', 8]);
  });

  it('is not harmed by an error in netbridge, wherever that is', async () => {
    const parts = 8; // most of the time they wait for something
    // They change nothing that the app sees, but have it look for one with each call, and wait.
    const rules = [
      { id: 'never', url: 'http://nowhere.test/*/a', response: { status: 200, headers: {}, body: '"' } },
      { id: 'late', url: '*/json?*case=get_response', delayMs: 1 },
    ];
    const file = write('faults.json', JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));
    const runs = await Promise.all(Array.from({ length: parts }, (_, i) => under([fixture('faults.rb'), String(i), String(parts)], { options: ['--mocks', file], timeoutMs: 150_000 })));
    for (const { stdout, stderr, ended } of runs) {
      assert.doesNotMatch(stderr, /hangs|Fault/);
      assert.match(stdout, /^tried \d\d+ methods, \d+ of them are not called in the cases\n$/);
      assert.equal(ended, 'exit code 0');
    }
  });

  it('leaves nothing open when a timeout of the app strikes', async () => {
    const { stdout, stderr, ended, calls } = await under([fixture('strikes.rb')]);
    assert.deepEqual([stderr, ended], ['', 'exit code 0']);
    const lines = stdout.trim().split('\n');
    const clients = lines.map((line) => line.split(' ')[0]);
    assert.equal(clients[0], 'net/http');
    assert.deepEqual(lines, clients.map((client) => `${client} answers {"echoed":"sent"}`));
    // Some strike before the agent has told of the call, and others once it is over.
    const struck = calls.filter((call) => queryOf(call).includes('struck='));
    const ends = new Set(struck.map((call) => call.error ?? 'none'));
    // With async-http it can also strike the one who waits for the call, which has it stopped.
    assert.deepEqual([...ends].filter((end) => !/^(none|Strike: struck|Async::\w+(: .*)?)$/.test(end)), []);
    for (const client of clients) {
      const cut = struck.filter((call) => call.error && queryOf(call).startsWith(`by=${client}&`));
      // libcurl may have the whole response before it lets a timeout strike.
      assert.ok(cut.length > (/typhoeus|curb/.test(client) ? 0 : 20), `${client}: ${cut.length}`);
    }
  });

  it('is not harmed by a netbridge that is broken', async () => {
    const file = write('broken.rb', "require 'net/http'\nputs Net::HTTP.get(URI(ENV['ORIGIN'] + '/json'))\n");
    const damages = {
      'start.rb': [undefined, 'def (', "raise 'broken'", 'LOCK = nil; def self.look() raise NotImplementedError end; look'],
      'on_net_http.rb': [undefined, 'def (', "raise 'broken'", 'module NetHttp; def self.patch(_) raise NotImplementedError end end'],
      'link.rb': [undefined, 'class Link; end'],
    };
    for (const [name, texts] of Object.entries(damages)) {
      await Promise.all(texts.map(async (text, i) => {
        const folder = path.join(dir, `broken-${name}-${i}`);
        fs.cpSync(path.dirname(AGENT), folder, { recursive: true });
        if (text) fs.writeFileSync(path.join(folder, 'netbridge', name), text);
        else fs.rmSync(path.join(folder, 'netbridge', name));
        const env = { RUBYOPT: `-r${folder.replaceAll('\\', '/')}/_netbridge.rb`, NETBRIDGE_PORT: '9', NETBRIDGE_TOKEN: 'x' };
        assert.deepEqual(await alone([file], { env }), { stdout: '{"route":"json","ok":true}\n', stderr: '', ended: 'exit code 0' }, `${name}: ${text}`);
      }));
    }
  });

  it('gets the answers that mock rules have', async () => {
    const rules = [
      { id: 'answer', url: '*/answer*', response: { status: 418, headers: { 'x-mock': 'yes' }, body: { mocked: true } } },
      { id: 'nowhere', url: 'https://nowhere.test/*', method: 'POST', response: { status: 200, headers: { 'content-type': 'text/plain' }, body: 'here' } },
      { id: 'refuse', url: '*/refuse*', fail: 'ECONNREFUSED' },
      { id: 'late', url: '*?a=late*', delayMs: 1000 },
    ];
    const file = write('mocks.json', JSON.stringify(rules.map((rule) => ({ enabled: true, method: '', ...rule }))));
    const { stdout, stderr, ended, calls } = await under([fixture('mocks.rb')], { options: ['--mocks', file] });
    assert.deepEqual([stderr, ended], ['', 'exit code 0']);
    const errors = {
      net_http: ['Errno::ECONNREFUSED', 'Net::ReadTimeout'],
      persistent: ['Net::HTTP::Persistent::Error', 'Net::ReadTimeout'],
      faraday: ['Faraday::ConnectionFailed', 'Faraday::TimeoutError'],
      httparty: ['Errno::ECONNREFUSED', 'Net::ReadTimeout'],
      rest_client: ['Errno::ECONNREFUSED', 'RestClient::Exceptions::ReadTimeout'],
      excon: ['Excon::Error::Socket', 'Excon::Error::Timeout'],
      http_rb: ['HTTP::ConnectionError', 'HTTP::TimeoutError'],
      httpclient: ['Errno::ECONNREFUSED', 'HTTPClient::ReceiveTimeoutError'],
      httpx: ['HTTPX::ConnectionError', 'HTTPX::ReadTimeoutError'],
      typhoeus: ['couldnt_connect', 'operation_timedout'],
      hydra: ['couldnt_connect', 'operation_timedout'],
      curb: ['Curl::Err::ConnectionFailedError', 'Curl::Err::TimeoutError'],
      async_http: ['Errno::ECONNREFUSED', `${ruby.version >= 300 ? 'IO' : 'Async'}::TimeoutError`],
    };
    const lines = stdout.trim().split('\n');
    assert.equal(lines.pop(), 'socket true');
    const names = [...new Set(lines.map((line) => line.split(' ')[0]))];
    assert.equal(names[0], 'net_http');
    for (const name of names) {
      assert.deepEqual(lines.filter((line) => line.startsWith(`${name} `)), [
        `${name} answer 418 yes {"mocked":true}`,
        `${name} nowhere 200 none here`,
        `${name} refuse ${errors[name][0]}`,
        `${name} late 200 none {"echoed":"sent"}`,
        `${name} too-late ${errors[name][1]}`,
        `${name} real 200 none {"echoed":"sent"}`,
      ]);
      // Faraday sorts the parameters.
      const param = (call, key) => new URL(call.url).searchParams.get(key);
      const mocked = calls.filter((call) => param(call, 'by') === name).map((call) => [
        param(call, 'is'), call.mocked, call.mockAction, call.status, call.reqBody,
      ]);
      assert.deepEqual(mocked.map((call) => call[0]), ['answer', 'nowhere', 'refuse', 'late', 'too-late', 'real'], name);
      const [tooLate] = mocked.splice(4, 1);
      assert.deepEqual(tooLate.slice(1, 3), ['late', 'delay'], name);
      assert.deepEqual(mocked, [
        ['answer', 'answer', 'response', 418, 'sent'],
        ['nowhere', 'nowhere', 'response', 200, 'sent'],
        ['refuse', 'refuse', 'fail', undefined, mocked[2][4]],
        ['late', 'late', 'delay', 200, 'sent'],
        ['real', undefined, undefined, 200, 'sent'],
      ], name);
    }
  });

  it('ends the way it would without netbridge', async () => {
    const ways = {
      by_an_error: [],
      by_exit: [],
      by_a_text: [],
      at_once: [],
      by_ctrl_c: [],
      by_force: [],
      with_a_call_at_the_end: ['at-the-end', 'at-the-very-end'],
      with_a_call_that_goes_on: ['goes-on'],
      with_an_open_connection: ['open'],
      as_another_program: ['another'],
      with_a_program: ['program'],
      ...(!windows && { by_a_signal: [], with_a_call_in_a_handler: ['in-the-handler'], with_children: ['after', 'child', 'grandchild', 'parent', 'quick'] }),
    };
    const queue = Object.entries(ways);
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [way, names] = next;
        const args = [fixture('ends.rb'), way];
        const [plain, { calls, ...run }] = await Promise.all([alone(args), under(args)]);
        assert.deepEqual(run, plain, way);
        assert.deepEqual(calls.map(queryOf).sort(), ['before', ...names].sort(), way);
        // In a handler for a signal some versions of Ruby can't have a timeout, and so no connection.
        const works = !plain.stderr.includes("can't be called from trap context");
        for (const { url, status, cancelled } of calls) {
          // Windows drops what a process has just sent when it ends like that.
          if (windows && ['by_force', 'at_once'].includes(way) && !status) continue;
          const isCancelled = /goes-on|open$/.test(url) ? true : undefined;
          assert.deepEqual({ url, status, cancelled }, { url, status: works || url.endsWith('before') ? 200 : undefined, cancelled: isCancelled }, way);
        }
      }
    }));
  });

  it('ends well with requests of Curb under way', { skip: !has('curb') && 'not installed' }, async () => {
    // libcurl tells what it does when Ruby frees a handle, and calling Ruby at that time crashes it.
    const file = write('curb_ends.rb', `
require 'curb'
def open_ones(name, &setup)
  Curl::Multi.new.tap { |multi| 3.times { |i| multi.add(Curl::Easy.new("#{ENV['ORIGIN']}/slow?#{name}-#{i}", &setup)) } }
end
def left(multi)
  turns = 0
  multi.perform { raise 'enough' if (turns += 1) > 5 }
rescue RuntimeError
  multi
end
case ARGV[0]
when 'added' then $kept = open_ones('added')
when 'left' then $kept = left(open_ones('left'))
when 'thrown-away'
  left(open_ones('thrown-away')) && nil
  20.times { GC.start && Array.new(1000) { 'x' * 100 } }
when 'in-a-thread'
  begun = Queue.new
  Thread.new { open_ones('in-a-thread') { |easy| easy.on_header { |line| line.tap { begun << 1 if line == "\\r\\n" }.bytesize } }.perform }
  3.times { begun.pop }
end
puts 'the end'
exit 3
`);
    const ways = { added: undefined, left: 'RuntimeError: enough', 'thrown-away': 'RuntimeError: enough', 'in-a-thread': true };
    await Promise.all(Object.entries(ways).map(async ([way, how]) => {
      const { calls, ...run } = await under([file, way]);
      assert.deepEqual(run, { stdout: 'the end\n', stderr: '', ended: 'exit code 3' }, way);
      // libcurl sends them at the same time, in any order.
      assert.deepEqual(calls.map((call) => [queryOf(call), call.cancelled ?? call.error]).sort(), how ? [0, 1, 2].map((i) => [`${way}-${i}`, how]) : [], way);
    }));
  });

  it('ends without waiting for netbridge', async () => {
    const file = write('patient.rb', `
require 'net/http'
link = NetbridgeAgent::Link
link.__send__(:remove_const, :LONG_PATIENCE)
link::LONG_PATIENCE = 60.0
Net::HTTP.get(URI(ENV['ORIGIN'] + '/json'))
puts Time.now.to_f
`);
    const { stdout, stderr, calls } = await under([file]);
    const late = Date.now() - Number(stdout) * 1000;
    assert.deepEqual([stderr, calls.length], ['', 1]);
    assert.ok(late < 30_000, `it took ${late} ms`);
  });

  it('can talk to netbridge itself, which is not a call to show or to mock', async () => {
    const file = write('own_calls.rb', `
require 'net/http'
require 'open-uri'
%w[localhost 127.0.0.1].each do |host|
  url = "http://#{host}:#{ENV['NETBRIDGE_PORT']}/api/requests"
  puts Net::HTTP.get(URI(url)), URI.open(url, &:read)
end
`);
    const mocks = write('all.json', JSON.stringify([{ id: 'all', enabled: true, method: '', url: '*', fail: 'ECONNREFUSED' }]));
    const { stdout, stderr, ended, calls } = await under([file], { options: ['--mocks', mocks] });
    assert.deepEqual([stdout, stderr, ended, calls], ['[]\n[]\n[]\n[]\n', '', 'exit code 0', []]);
  });

  it('keeps its own options and load path', async () => {
    write('own/hello.rb', "puts 'hello from my own'\n");
    const file = write('look.rb', "p $VERBOSE, $LOAD_PATH, $0, ARGV, $LOADED_FEATURES.grep_v(/_netbridge/), ENV['RUBYLIB']\n");
    const env = { RUBYOPT: [process.env.RUBYOPT, '-W0 -rhello'].filter(Boolean).join(' '), RUBYLIB: [path.join(dir, 'own'), process.env.RUBYLIB].filter(Boolean).join(path.delimiter) };
    const plain = await alone([file, 'one', 'two three'], { env });
    assert.match(plain.stdout, /^hello from my own\nnil\n/);
    assert.deepEqual({ ...(await under([file, 'one', 'two three'], { env })), calls: undefined }, { ...plain, calls: undefined });
    for (const flags of [['--disable=gems'], ['--disable=rubyopt'], ['-w', '-rset']]) {
      const args = [...flags, '-e', 'p $VERBOSE, defined?(Gem); require "net/http"; puts Net::HTTP.get(URI(ENV["ORIGIN"] + "/json"))'];
      const { calls, ...run } = await under(args);
      assert.deepEqual(run, await alone(args), flags.join(' '));
      assert.equal(calls.length, flags[0] === '--disable=rubyopt' ? 0 : 1, flags.join(' '));
    }
  });

  it('is captured under Bundler', async () => {
    // Without any gem, so that there is nothing to install.
    write('bundled/Gemfile', "source 'https://rubygems.org'\n");
    const app = (setup) => `${setup}require 'net/http'\nputs [ARGV[0], $".grep(/bundler\\/setup/).size, Net::HTTP.get(URI("#{ENV['ORIGIN']}/json?#{ARGV[0]}"))].join(' ')\n`;
    write('bundled/plain.rb', app(''));
    write('bundled/setup.rb', app("require 'bundler/setup'\n"));
    write('bundled/unbundled.rb', app("require 'bundler'\nBundler.with_unbundled_env { system(RbConfig.ruby, 'plain.rb', 'child') }\n"));
    const cwd = path.join(dir, 'bundled');
    // The tests may run under Bundler themselves. It keeps what the variables were before that.
    const outer = Object.keys(process.env).filter((name) => /^BUNDLER_|^RUBY(OPT|LIB)$/.test(name));
    const env = { ...Object.fromEntries(outer.map((name) => [name, undefined])), BUNDLE_GEMFILE: path.join(cwd, 'Gemfile') };
    const bundle = ['-e', "load Gem.bin_path('bundler', 'bundle')", 'exec', ruby.command];
    await alone([...bundle, '-e', ''], { cwd, env }); // makes the Gemfile.lock
    for (const [args, wanted] of [
      [[...bundle, 'plain.rb', 'exec'], ['exec 1 plain.rb']],
      [['setup.rb', 'setup'], ['setup 1 setup.rb']],
      [[...bundle, 'unbundled.rb', 'parent'], ['child 0 plain.rb', 'parent 1 unbundled.rb']],
    ]) {
      const { calls, stdout, ...run } = await under(args, { cwd, env });
      const plain = await alone(args, { cwd, env });
      assert.deepEqual({ stdout, ...run }, plain);
      const loaded = stdout.match(/^\w+ \d/gm) ?? [];
      assert.deepEqual(loaded.map((line, i) => `${line} ${path.basename(calls[i]?.stack[0].file ?? '')}`), wanted, stdout);
      assert.deepEqual(calls.map(queryOf), wanted.map((line) => line.split(' ')[0]));
    }
  });

  it('is captured when a script or program gives RUBYOPT a value of its own', async () => {
    write('app.rb', `require 'net/http'\nputs "[app] #{ARGV[0]} #{$VERBOSE.inspect} #{Net::HTTP.get(URI("#{ENV['ORIGIN']}/json?#{ARGV[0]}"))}"\n`);
    write('start.cjs', `require('child_process').spawn(process.argv[2], ['app.rb', 'program'], { env: { ...process.env, RUBYOPT: '-W0' }, stdio: 'inherit' });`);
    const set = windows ? 'set RUBYOPT=-W0&&' : 'RUBYOPT=-W0';
    // Without a path in quotes: how those are read is another matter.
    const command = path.isAbsolute(ruby.command) ? 'ruby' : ruby.command;
    const PATH = [...(path.isAbsolute(ruby.command) ? [path.dirname(ruby.command)] : []), process.env.PATH].join(path.delimiter);
    write('package.json', JSON.stringify({ private: true, scripts: { dev: `${set} ${command} app.rb script` } }));
    const runs = await Promise.all([
      under([], { command: ['npm', 'run', 'dev'], env: { PATH } }),
      under([], { command: [process.execPath, 'start.cjs', ruby.command] }),
    ]);
    for (const [i, name] of ['script', 'program'].entries()) {
      const { stdout } = runs[i];
      assert.match(stdout, new RegExp(`^\\[app\\] ${name} nil \\{"route"`, 'm'));
      // npm may look for a newer npm.
      const calls = runs[i].calls.filter((call) => call.url.startsWith(origin.url));
      assert.deepEqual(calls.map(queryOf), [name]);
      assert.equal(path.basename(calls[0].stack[0].file), 'app.rb');
    }
  });

  // RUBYOPT can't have a space in it.
  for (const name of ["it's my folder", 'Bücher']) {
    it(`is captured by a netbridge in a folder that is called ${name}`, async () => {
      const home = path.join(dir, name);
      // Not by cpSync(): on Windows that of Node 22 gives the folder another name.
      for (const part of ['dist', 'ui', 'package.json']) await fs.promises.cp(path.join(ROOT, part), path.join(home, part), { recursive: true });
      const file = write(`english-${name.length}.rb`, `
require 'English'
require 'net/http'
system(RbConfig.ruby, '-e', 'exit 3')
puts $CHILD_STATUS.exitstatus, $LOAD_PATH.grep(/my folder|cher/).size, Net::HTTP.get(URI(ENV['ORIGIN'] + '/json'))
`);
      const { calls, ...run } = await under([file], { cli: path.join(home, 'dist', 'cli.js') });
      assert.deepEqual(run, { stdout: '3\n0\n{"route":"json","ok":true}\n', stderr: '', ended: 'exit code 0' });
      assert.equal(calls.length, 1);
    });
  }

  describe('on a server that has a command', () => {
    const servers = {
      puma: ['puma', 'puma', (port) => ['-b', `tcp://127.0.0.1:${port}`]],
      'puma with workers': ['puma', 'puma', (port) => ['-b', `tcp://127.0.0.1:${port}`, '-w', '2', '--preload'], windows && 'not there on Windows'],
      'puma by rackup': [has('rackup') ? 'rackup' : 'rack', 'rackup', (port) => ['-s', 'puma', '-o', '127.0.0.1', '-p', String(port)]],
      unicorn: ['unicorn', 'unicorn', (port) => ['-l', `127.0.0.1:${port}`]],
      falcon: ['falcon', 'falcon', (port) => ['serve', '-n', '1', '-b', `http://127.0.0.1:${port}`, '-c']],
      webrick: [has('rackup') ? 'rackup' : 'rack', 'rackup', (port) => ['-s', 'webrick', '-o', '127.0.0.1', '-p', String(port)]],
    };
    for (const [name, [gem, program, args, skip]] of Object.entries(servers)) {
      // On Ruby 4.0 unicorn crashes, with netbridge or without.
      const missing = !has(gem) || !has(name.split(' ')[0]) || (name === 'unicorn' && ruby.version >= 400);
      it(`has its calls under the requests: ${name}`, { skip: skip || (missing && 'not installed') }, async () => {
        const port = await freePort();
        const start = "load Gem.bin_path(*ARGV.shift(2))";
        // In CI falcon asks for the width of the terminal, and on macOS a socket in place of one is an error.
        const env = envOf({ RACK_ENV: 'production', CONSOLE_OUTPUT: 'Serialized' });
        const nb = await runCli({ command: [ruby.command, '-e', start, gem, program, ...args(port), fixture('app.ru')], env, cwd: dir });
        try {
          const ask = (target, method = 'GET') => fetch(`http://127.0.0.1:${port}${target}`, { method }).then(async (res) => [res.status, await res.text()]);
          await waitFor(() => ask('/up'), { timeoutMs: 60_000, label: `the server\n${nb.output}` });
          assert.deepEqual(await ask('/now?a=%20b'), [200, '{"route":"json","ok":true}']);
          assert.deepEqual(await ask('/later'), [200, '{"route":"terse"}']);
          assert.equal((await ask('/error'))[0], 500);
          // Most servers don't read what the app has for a body there, they only close it.
          assert.deepEqual(await ask('/nothing'), [204, '']);
          assert.deepEqual(await ask('/nothing', 'HEAD'), [200, '']);
          const list = await nb.waitForRequests((all) => all.length >= 10 && all.every(settled), `its calls\n${nb.output}`);
          // Workers each tell of their own requests, so the order can be another one.
          const requests = list.filter((call) => call.source === 'inbound');
          const seen = requests.map((request) => `${request.url} ${pathOf(list.find((call) => call.parentId === request.id))}`).sort();
          assert.deepEqual(seen, ['/error /gzip', '/later /terse', '/nothing /json', '/nothing /json', '/now?a=%20b /json'].map((line) => `http://127.0.0.1:${port}${line}`));
          assert.deepEqual(requests.filter((request) => !request.url.endsWith('/error')).map((request) => request.state), Array(4).fill('done'));
          for (const { stack } of list.filter((call) => call.parentId)) assert.equal(path.basename(stack[0].file), 'app.ru');
        } finally {
          await nb.stop();
        }
        assert.doesNotMatch(nb.output, /error in the Ruby agent/);
      });
    }
  });

  it('can make many calls at the same time', async () => {
    const file = write('storm.rb', `
require 'net/http'
jobs = Queue.new
300.times { |i| jobs << i }
origin = URI(ENV['ORIGIN'])
right = Array.new(16) do
  Thread.new do
    count = 0
    until jobs.empty?
      i = jobs.pop(true) rescue break
      count += 1 if Net::HTTP.post(origin + "/echo?n=#{i}", "body #{i}").body == "{\\"echoed\\":\\"body #{i}\\"}"
    end
    count
  end
end
puts right.sum(&:value)
`);
    const { stdout, calls } = await under([file]);
    assert.equal(stdout, '300\n');
    assert.equal(new Set(calls.map((call) => call.id)).size, 300);
    for (const { url, reqBody, resBody } of calls) {
      const body = `body ${new URL(url).searchParams.get('n')}`;
      assert.deepEqual([reqBody, resBody], [body, JSON.stringify({ echoed: body })]);
    }
  });

  it('has the error of the app in the list if a server says something odd', async () => {
    const OK = 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok';
    const server = net.createServer((socket) => {
      socket.on('error', () => {}).on('data', (data) => {
        if (/^GET/.test(data)) socket.write(`${OK}, and more`);
        else if (/switch/.test(data)) socket.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: other\r\n\r\nhello');
        else if (/^POST/.test(data)) socket.write(OK);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const code = `
require 'net/http'
told = ->(&call) { p((call[].body rescue $!.class)) }
Net::HTTP.start('127.0.0.1', ${server.address().port}) do |http|
  told.() { http.get('/more') }
  told.() { http.post('/next', 'x') }
end
Net::HTTP.start('127.0.0.1', ${server.address().port}) { |http| told.() { http.post('/switch', 'x') } }
`;
      const { stdout, stderr, calls } = await under(['-e', code]);
      assert.deepEqual([stdout, stderr], ['"ok"\nNet::HTTPBadResponse\nEOFError\n', '']);
      assert.deepEqual(calls.map((call) => [pathOf(call), call.status, call.error?.split(':')[0]]), [
        ['/more', 200, undefined],
        ['/next', undefined, 'Net'],
        ['/switch', undefined, 'EOFError'],
      ]);
    } finally {
      server.close();
    }
  });

  it('has only the beginning of a long body in the list', async () => {
    const code = "require 'net/http'; p Net::HTTP.post(URI(ENV['ORIGIN'] + '/echo'), 'x' * 300_000).body.size";
    const { stdout, stderr, calls } = await under(['-e', code], { env: { NETBRIDGE_BODY_LIMIT: '2KB' } });
    const size = 300_000 + '{"echoed":""}'.length;
    assert.deepEqual([stdout, stderr], [`${size}\n`, '']);
    const [{ reqBody, reqBodyTruncated, reqBodySize, resBody, resBodyTruncated, resBodySize }] = calls;
    assert.deepEqual([reqBody.length, reqBodyTruncated, reqBodySize], [2048, true, 300_000]);
    assert.deepEqual([resBody.length, resBodyTruncated, resBodySize], [2048, true, size]);
  });

  it('can go on in the background and close all files', { skip: windows && 'not there on Windows' }, async () => {
    const file = write('daemon.rb', `
require 'net/http'
call = ->(name) { Net::HTTP.get(URI("#{ENV['ORIGIN']}/json?#{name}")) }
call['before']
Process.daemon(true, true) if ARGV[0] == 'daemon'
# The way that the daemons gem does it.
ObjectSpace.each_object(IO) { |io| io.close unless [STDIN, STDOUT, STDERR].include?(io) || io.closed? rescue nil }
3.upto(50) { |number| IO.for_fd(number, autoclose: false).close rescue nil } if ARGV[0] == 'all'
own = Array.new(4) { |i| File.open("#{ARGV[0]}-#{i}", 'w') }
call['after']
own.each { |one| one.write('mine'); one.close }
File.write("#{ARGV[0]}-done", 'yes')
`);
    for (const how of ['daemon', 'known', 'all']) {
      const nb = await runCli({ args: ['--keep-open'], command: [ruby.command, file, how], env: envOf(), cwd: dir });
      try {
        await waitFor(() => fs.existsSync(path.join(dir, `${how}-done`)), { label: `the end of ${how}\n${nb.output}`, timeoutMs: 30_000 });
        await nb.waitForRequests((list) => list.length === 2 && list.every(settled) && list.map(queryOf).join() === 'before,after', `the calls of ${how}`);
        for (let i = 0; i < 4; i++) assert.equal(fs.readFileSync(path.join(dir, `${how}-${i}`), 'utf8'), 'mine', how);
      } finally {
        await nb.stop();
      }
    }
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
    async function start(options, { size = 1, env, args } = {}) {
      const file = write('slow.rb', `
require 'net/http'
$stdout.sync = true
body = 'x' * ARGV[0].to_i
call = lambda do |name|
  Net::HTTP.post(URI("#{ENV['ORIGIN']}/echo?#{name}"), body).code
rescue SystemCallError => error
  error.message
end
puts call['mocked']
STDIN.gets
start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
# If each of them waited for netbridge, that would be four seconds.
puts [call['two'], call['three'], Process.clock_gettime(Process::CLOCK_MONOTONIC) - start > 3.5 ? 'late' : 'at once'].join(' ')
STDIN.gets
`);
      const collector = await startSlowCollector({ rules: [{ id: 'r', enabled: true, method: '', url: '*mocked', fail: 'by a rule' }], ...options });
      const own = { RUBYOPT: `-r${AGENT.replaceAll('\\', '/')} ${process.env.RUBYOPT ?? ''}`, NETBRIDGE_PORT: String(collector.port), NETBRIDGE_TOKEN: 'x' };
      const child = spawn(ruby.command, args ?? [file, String(size)], { cwd: dir, env: { ...process.env, ...envOf(own), ...env }, stdio: 'pipe' });
      child.stdin.on('error', () => {}); // the script in a Ractor reads nothing and may have ended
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
          assert.deepEqual([await ended, printed.stderr], [0, '']);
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

    it('waits for them once, and tells of its calls as soon as it can', async () => {
      const app = await start();
      assert.equal(await app.line(), '200');
      app.goOn();
      assert.equal(await app.line(), '200 200 at once');
      setTimeout(app.collector.answer, 500);
      await app.end();
      assert.deepEqual(app.calls(), ['mocked end', 'two end', 'three end']);
    });

    it('ends by itself if there is never an answer', async () => {
      const app = await start();
      await app.line();
      app.goOn();
      await app.line();
      await app.end();
      assert.deepEqual(app.calls(), []);
    });

    // On Windows one can hang by itself, see cases.rb.
    const noRactor = ruby?.version < 400 ? 'Net::HTTP does not work in one' : windows && 'Ractors hang on Windows';
    it('ends by itself if a Ractor has made the call', { skip: noRactor }, async () => {
      const code = `
require 'net/http'
puts Array.new(3) { |i| Ractor.new("#{ENV['ORIGIN']}/json?#{i}".freeze) { |url| Net::HTTP.get(URI(url)).size } }.sum(&:value)
puts Net::HTTP.get(URI(ENV['ORIGIN'] + '/json')).size
`;
      const app = await start({}, { args: ['-W0', '-e', code] });
      assert.deepEqual([await app.line(), await app.line()], ['78', '26']);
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
  });

  it('goes on without netbridge when that is gone, and without its mock rules', async () => {
    const file = write('goes_on.rb', `
require 'net/http'
call = -> { Net::HTTP.get_response(URI(ENV['ORIGIN'] + '/json?mocked')).code }
tell = ->(text) { File.open('told', 'ab') { |file| file << text << "\\n" } }
tell[call[]]
3000.times { File.exist?('gone') ? break : sleep(0.01) }
start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
tell[Array.new(5) { call[] }.join(' ')]
tell[Process.clock_gettime(Process::CLOCK_MONOTONIC) - start < 5 ? 'at once' : 'late']
`);
    const mocks = write('gone.json', JSON.stringify([{ id: 'm', enabled: true, method: '', url: '*mocked', response: { status: 418, headers: {}, body: '' } }]));
    const told = () => (fs.existsSync(path.join(dir, 'told')) ? fs.readFileSync(path.join(dir, 'told'), 'utf8') : '');
    // Windows ends what a program started along with it, unless that is detached.
    const start = `require('child_process').spawn(process.argv[1], [process.argv[2]], { detached: true, stdio: 'ignore' })`;
    const nb = await runCli({ args: ['--mocks', mocks], command: [process.execPath, '-e', start, ruby.command, file], env: envOf(), cwd: dir });
    await waitFor(() => told() === '418\n', { label: 'the first call' });
    nb.child.kill('SIGKILL');
    await nb.exited;
    await sleep(50);
    write('gone', '');
    await waitFor(() => told().endsWith('at once\n'), { label: 'the calls after it' });
    assert.equal(told(), '418\n200 200 200 200 200\nat once\n');
    await nb.stop();
  });
});

it('the file that every Ruby loads can be read by old ones too', () => {
  const text = fs.readFileSync(path.join(ROOT, 'agents', 'ruby', '_netbridge.rb'), 'latin1').replaceAll('\r\n', '\n');
  // Ruby 1.9 refuses a file with others, unless it names its encoding.
  assert.match(text, /^[\n -~]+$/);
  // And these signs came later: `&.`, `name: value`, `<<~`.
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, '').replace(/"[^"]*"|'[^']*'/g, '""'), /&\.|\w: |<<~/);
});
