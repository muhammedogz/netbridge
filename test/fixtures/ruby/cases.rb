# frozen_string_literal: true

# What an app on Ruby does that netbridge has a hand in. Each case returns what
# the app gets to see of it, so that this can be compared.
#
#     ruby cases.rb [name…]
#
# The cases of gems that aren't installed are left out. The url of a call has
# the name of its case in it.
require 'logger' # or Rails 6.1 wouldn't load
require 'net/http'
require 'open-uri'
require 'stringio'
require 'timeout'
require 'tmpdir'

ORIGIN = URI(ENV.fetch('ORIGIN'))
HOST = "#{ORIGIN.host}:#{ORIGIN.port}"
ORIGIN2 = URI(ENV.fetch('ORIGIN2', 'http://127.0.0.1:9')) # one that speaks HTTP/2
NOBODY = URI('http://127.0.0.1:9/') # no server is there
CASES = {}

def there?(file)
  require file
  true
rescue LoadError
  false
end

# Makes a case of the method that follows, which makes calls. It gets a way to
# have the url for one. The rest is what has to be there for it.
def a_case(*needs, name)
  return unless needs.all? { |need| need == true || (need && there?(need)) }
  CASES[name] = ->(path, of = name) { URI("#{ORIGIN}#{path}#{path.include?('?') ? '&' : '?'}case=#{of}") }
end

def session(options = {}, &block)
  Net::HTTP.start(ORIGIN.host, ORIGIN.port, options, &block)
end

# ---------------------------------------------------------------------------
# Net::HTTP and open-uri
# ---------------------------------------------------------------------------

a_case def get_response(url)
  response = Net::HTTP.get_response(url['/json'])
  [response.code, response.message, response['content-type'], response.body]
end

a_case def one_connection(url)
  session do |http|
    first = http.request(Net::HTTP::Post.new(url['/echo'], 'X-Mine' => 'yes'), 'one')
    second = http.post(url['/echo'].request_uri, 'two')
    [first.to_hash.keys.sort, first.body, second.body, http.started?]
  end
end

a_case def by_hand(url)
  http = Net::HTTP.new(ORIGIN.host, ORIGIN.port)
  http.start
  response = http.request_get(url['/gzip'])
  http.finish
  [response.body, http.started?]
end

a_case def in_chunks(url)
  request = Net::HTTP::Post.new(url['/echo'], 'Transfer-Encoding' => 'chunked')
  request.body_stream = StringIO.new('from a stream')
  session { |http| http.request(request).body }
end

a_case def with_a_length(url)
  request = Net::HTTP::Post.new(url['/echo'], 'Content-Length' => '11')
  request.body_stream = StringIO.new('from a file')
  session { |http| http.request(request).body }
end

a_case def a_form(url)
  Net::HTTP.post_form(url['/echo'], 'a' => "\u00fc", 'b' => %w[1 2]).body
end

a_case def piece_by_piece(url)
  sizes = []
  session { |http| http.request_get(url['/big?kb=100']) { |response| response.read_body { |piece| sizes << piece.bytesize } } }
  sizes.sum
end

a_case def only_the_head(url)
  session { |http| http.head(url['/json'].request_uri).then { |response| [response.code, response['content-type'], response.body] } }
end

a_case def open_uri(url)
  URI.open(url['/json']) { |file| [file.status, file.content_type, file.read(5), file.read, file.base_uri == url['/json']] }
end

a_case def not_found(url)
  URI.open(url['/nowhere'], &:read)
end

a_case def refused(_)
  Net::HTTP.get(NOBODY + '?case=refused')
end

a_case def closed_by_the_server(url)
  Net::HTTP.post(url['/boom'], '')
end

# Net::HTTP sends such a request again if there was no answer.
a_case def closed_twice(url)
  Net::HTTP.get(url['/boom'])
end

a_case def given_up(url)
  session { |http| http.request_get(url['/big?kb=2000']) { |response| response.read_body { |piece| return piece[0] } } }
end

a_case def too_slow(url)
  session(read_timeout: 0.03) { |http| http.post(url['/slow?times=100'].request_uri, '') }
end

# Long enough for a slow machine to send the request. One that never goes out may not be in the list.
a_case def out_of_time(url)
  Timeout.timeout(0.3) { Net::HTTP.post(url['/slow?times=100'], '') }
end

# Time is up while the app has a piece of the body. Up to Ruby 3.2 that is thrown, and no error on the way out.
a_case def out_of_time_with_a_piece(url)
  Timeout.timeout(0.3) { session { |http| http.request_get(url['/slow?times=100']) { |response| response.read_body { sleep 2 } } } }
end

a_case def no_such_file(_)
  %i[require load require_relative].map { |way| error_of { __send__(way, 'not/there') } }
end

# ---------------------------------------------------------------------------
# Gems for it
# ---------------------------------------------------------------------------

a_case 'faraday', def faraday_post(url)
  response = Faraday.post(url['/echo'], '{"a":[1,"ü"]}', 'Content-Type' => 'application/json')
  [response.status, response.reason_phrase, response.body]
end

a_case 'faraday', def faraday_refused(_)
  Faraday.get(NOBODY + '?case=faraday_refused')
end

a_case 'httparty', def httparty_get(url)
  response = HTTParty.get(url['/gzip'])
  [response.code, response.parsed_response]
end

a_case 'rest-client', def rest_client_post(url)
  RestClient.post(url['/echo'].to_s, 'a' => '1').then { |response| [response.code, response.body] }
end

a_case 'net/http/persistent', def persistent(url)
  http = Net::HTTP::Persistent.new
  %w[/json /gzip].map { |path| http.request(url[path]).body }
ensure
  http&.shutdown
end

# ---------------------------------------------------------------------------
# Clients that do without Net::HTTP
# ---------------------------------------------------------------------------

a_case 'excon', def excon(url)
  connection = Excon.new(ORIGIN.to_s, persistent: true)
  parts = ['from ', 'a stream']
  sizes = []
  one, two = %w[/json /gzip].map { |path| { method: :get, path: url[path].request_uri } }
  [
    connection.get(path: '/json', query: { case: 'excon', a: 'ü' }).then { |response| [response.status, response.reason_phrase, response.body] },
    connection.post(path: url['/echo'].request_uri, body: 'ü', headers: { 'X-Mine' => 'yes' }).body,
    connection.post(path: url['/echo'].request_uri, request_block: -> { parts.shift.to_s }).body,
    connection.head(path: url['/json'].request_uri).then { |response| [response.status, response.body] },
    connection.requests([one, two]).map(&:body),
    connection.get(path: url['/big?kb=100'].request_uri, response_block: ->(piece, *) { sizes << piece.bytesize }).status,
    sizes.sum,
  ]
ensure
  connection&.reset
end

a_case 'excon', def excon_fails(url)
  [
    error_of { Excon.get(url['/boom'].to_s) },
    error_of { Excon.get(url['/boom'].to_s, idempotent: true, retry_limit: 2) },
    error_of { Excon.get(url['/slow?times=100'].to_s, timeout: 0.05) },
    error_of { Timeout.timeout(0.3) { Excon.post(url['/slow?times=100'].to_s) } },
    error_of { Excon.get(url['/nowhere'].to_s, expects: 200) }[0],
    error_of { Excon.get(url['/big?kb=2000'].to_s, response_block: ->(*) { raise 'a bug of the app' }) },
  ]
end

# On Windows excon doesn't notice, and waits for as long as it may.
a_case 'excon', def excon_refused(_)
  Excon.get("#{NOBODY}?case=excon_refused", connect_timeout: 1)
end

# The way to Docker.
a_case !Gem.win_platform?, 'excon', 'socket', def excon_unix(url)
  Dir.mktmpdir do |dir|
    server = UNIXServer.new("#{dir}/s")
    thread = Thread.new do
      client = server.accept
      nil until client.gets == "\r\n"
      client << "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi"
      client.close
    end
    Excon.get('unix:///', socket: "#{dir}/s", path: url['/info'].request_uri).body
  ensure
    thread&.kill
    server&.close
  end
end

a_case 'http', def http_rb(url)
  [
    HTTP.get(url['/json'], params: { a: 'ü' }).then { |response| [response.code, response.reason, response.to_s] },
    HTTP.headers('X-Mine' => 'yes').post(url['/echo'], json: { a: 'ü' }).to_s,
    HTTP.post(url['/echo'], form: { a: 'ü' }).to_s,
    HTTP.headers('Transfer-Encoding' => 'chunked').post(url['/echo'], body: ['from ', 'a stream'].each).to_s,
    HTTP.head(url['/json']).then { |response| [response.code, response.to_s] },
    HTTP.persistent(ORIGIN.to_s) { |http| %w[/big?kb=100 /gzip].map { |path| http.get(url[path].request_uri).to_s.bytesize } },
  ]
end

# It can only send a part of that at a time.
a_case 'http', def http_rb_upload(url)
  HTTP.timeout(connect: 5, write: 5, read: 5).post(url['/echo'], body: 'x' * 3_000_000).to_s.bytesize
end

a_case 'http', def http_rb_fails(url)
  [
    error_of { HTTP.get(url['/boom']) },
    error_of { HTTP.timeout(connect: 5, read: 0.03).post(url['/slow?times=100']).to_s },
    error_of { HTTP.timeout(0.2).get(url['/slow?times=100']).to_s }[0],
    error_of { Timeout.timeout(0.3) { HTTP.post(url['/slow?times=100']).to_s } },
    HTTP::Client.new.then { |http| [http.get(url['/big?kb=2000']).body.readpartial[0], http.close] },
  ]
end

a_case 'http', def http_rb_refused(_)
  HTTP.get("#{NOBODY}?case=http_rb_refused")
end

a_case 'httpclient', def httpclient(url)
  client = HTTPClient.new
  size = 0
  [
    client.get(url['/json'], a: 'ü').then { |response| [response.status, response.reason, response.body] },
    client.post(url['/echo'], 'ü', 'X-Mine' => 'yes').body,
    client.post(url['/echo'], a: 'ü', b: '2').body,
    client.post(url['/echo'], StringIO.new('from a file')).body,
    client.head(url['/json']).then { |response| [response.status, response.body] },
    client.get_content(url['/big?kb=100']) { |piece| size += piece.bytesize },
    size,
    client.get(url['/gzip'], nil, 'Accept-Encoding' => 'gzip').body.bytesize,
  ]
ensure
  client&.reset_all
end

a_case 'httpclient', def httpclient_fails(url)
  hasty = HTTPClient.new.tap { |client| client.receive_timeout = 0.03 }
  test = HTTPClient.new.tap { |client| client.test_loopback_http_response << "HTTP/1.0 200 OK\r\n\r\nmade up" }
  [
    error_of { HTTPClient.post(url['/boom']) }[0],
    error_of { hasty.post(url['/slow?times=100']) },
    error_of { Timeout.timeout(0.3) { HTTPClient.post(url['/slow?times=100']) } },
    error_of { HTTPClient.get_content(url['/big?kb=2000']) { raise 'a bug of the app' } },
    test.get(url['/json']).body,
  ]
end

a_case 'httpclient', def httpclient_refused(_)
  HTTPClient.get(NOBODY, case: 'httpclient_refused')
end

# ---------------------------------------------------------------------------
# Clients that can do HTTP/2 as well
# ---------------------------------------------------------------------------

def over_http2(url)
  url.dup.tap { |one| one.port = ORIGIN2.port }
end

a_case 'httpx', def httpx(url)
  bodies = [{ json: { a: 'ü' } }, { form: { a: 'ü' } }, { headers: { 'transfer-encoding' => 'chunked' }, body: ['from ', 'a stream'] }]
  size = 0
  [
    HTTPX.get(url['/json'], params: { a: 'ü' }).then { |response| [response.status, response.version, response.to_s] },
    HTTPX.request(bodies.map { |body| ['POST', url['/echo'], body] }).map(&:to_s),
    HTTPX.head(url['/json']).then { |response| [response.status, response.to_s] },
    HTTPX.wrap { |http| 2.times.map { http.get(url['/gzip']).to_s } },
    HTTPX.plugin(:stream).get(url['/big?kb=100'], stream: true).each { |piece| size += piece.bytesize }.status,
    size,
  ]
end

a_case 'httpx', def httpx_fails(url)
  seen = ->(response) { [response.error.class, response.error.message] }
  [
    seen[HTTPX.get(url['/boom'])],
    seen[HTTPX.plugin(:retries).get(url['/boom'], max_retries: 1)],
    seen[HTTPX.with(timeout: { read_timeout: 0.05 }).post(url['/slow?times=100'])],
    error_of { Timeout.timeout(0.3) { HTTPX.post(url['/slow?times=100']) } },
    error_of { Timeout.timeout(0.3) { HTTPX.plugin(:stream).get(url['/slow?times=100'], stream: true).each { sleep 2 } } },
    error_of { HTTPX.get(url['/nowhere']).raise_for_status }[0],
    error_of { HTTPX.plugin(:stream).get(url['/big?kb=2000'], stream: true).each { raise 'a bug of the app' } },
  ]
end

a_case 'httpx', def httpx_refused(_)
  HTTPX.with(timeout: { connect_timeout: 1 }).get("#{NOBODY}?case=httpx_refused").then { |response| [response.error.class, response.error.message] }
end

a_case 'httpx', def httpx_http2(url)
  json, echo, gzip, refused, half, slow = %w[/json /echo /gzip /refused /half /drip?forever].map { |path| over_http2(url[path]) }
  HTTPX.with(fallback_protocol: 'h2').wrap do |http|
    [
      http.get(json, gzip).map { |response| [response.status, response.version, response.to_s] },
      http.post(echo, headers: { 'x-id' => '7' }, body: %w[a b].each).to_s,
      [refused, half].map { |one| http.post(one).then { |response| [response.error.class, response.error.message] } },
      http.with(timeout: { read_timeout: 0.05 }).get(slow).then { |response| response.error.class },
    ]
  end
end

def with_async_http(origin, **options)
  Async { Async::HTTP::Client.open(Async::HTTP::Endpoint.parse(origin.to_s, **options)) { |client| yield client } }.wait
end

a_case 'async/http', def async_http(url)
  size = 0
  with_async_http(ORIGIN) do |client|
    stream = Class.new(Protocol::HTTP::Body::Readable) { define_method(:read) { (@left ||= ['from ', 'a stream']).shift } }
    json, gzip, echo, big = %w[/json /gzip /echo /big?kb=100].map { |path| url[path].request_uri }
    [
      client.get(json, { 'x-mine' => 'yes' }).then { |response| [response.status, response.version, response.headers['content-type'], response.read] },
      client.post(echo, {}, ['a ', 'body']).read,
      client.post(echo, {}, stream.new).read,
      client.head(json).then { |response| [response.status, response.read] },
      Array.new(2) { Async { client.get(gzip).finish.join } }.map(&:wait),
      client.get(big).each { |piece| size += piece.bytesize },
      size,
    ]
  end
end

a_case 'async/http', def async_http_fails(url)
  boom, slow, nowhere, big = %w[/boom /slow?times=100 /nowhere /big?kb=2000].map { |path| url[path].request_uri }
  with_async_http(ORIGIN) do |client|
    [
      error_of { client.get(boom).read },
      error_of { client.post(boom, {}, ['sent']).read },
      error_of { Async::Task.current.with_timeout(0.05) { client.get(slow).read } },
      client.get(nowhere).then { |response| [response.status, response.read] },
      error_of { client.get(big).each { raise 'a bug of the app' } },
      client.get(big).then { |response| [response.body.read[0], response.close] },
    ]
  end
end

a_case 'async/http', def async_http_refused(_)
  with_async_http(NOBODY) { |client| error_of { client.get('/?case=async_http_refused') } }
end

a_case 'async/http', def async_http_http2(url)
  json, echo, trailers, refused, half = %w[/json /echo /trailers /refused /half].map { |path| url[path].request_uri }
  with_async_http(ORIGIN2, protocol: Async::HTTP::Protocol::HTTP2) do |client|
    [
      Array.new(2) { Async { client.get(json).then { |response| [response.status, response.version, response.read] } } }.map(&:wait),
      client.post(echo, { 'x-id' => '7' }, %w[a b]).read,
      client.get(trailers).then { |response| [response.read, response.headers['x-sum']] },
      error_of { client.post(refused).read },
      error_of { client.post(half).read },
    ]
  end
end

# ---------------------------------------------------------------------------
# Clients that have libcurl do it
# ---------------------------------------------------------------------------

a_case 'typhoeus', def typhoeus(url)
  size = 0
  big = Typhoeus::Request.new(url['/big?kb=100']).tap { |request| request.on_body { |piece| size += piece.bytesize } }
  hydra = Typhoeus::Hydra.new
  one, two = %w[/json /gzip].map { |path| Typhoeus::Request.new(url[path]) }
  hydra.queue(one)
  hydra.queue(two)
  [
    Typhoeus.get(url['/json'], params: { a: 'ü' }).then { |response| [response.code, response.status_message, response.headers['content-type'], response.body] },
    Typhoeus.post(url['/echo'], body: { a: 'ü' }, headers: { 'X-Mine' => 'yes' }).body,
    Typhoeus.put(url['/echo'], body: 'ü').body,
    Typhoeus.head(url['/json']).then { |response| [response.code, response.body] },
    Typhoeus.get(url['/moved'], followlocation: true).then { |response| [response.redirect_count, response.effective_url, response.body] },
    Typhoeus.get(url['/gzip'], accept_encoding: 'gzip').body,
    [big.run.code, size],
    [hydra.run, one.response.body, two.response.body.bytesize],
  ]
end

a_case 'typhoeus', def typhoeus_fails(url)
  # It would send a request again that got nothing from a connection it had used before.
  fresh = { fresh_connect: true }
  seen = ->(response) { [response.return_code, response.return_message] }
  buggy, enough = ['a bug of the app', nil].map do |error|
    Typhoeus::Request.new(url['/big?kb=2000']).tap { |request| request.on_body { error ? raise(error) : :abort } }
  end
  [
    seen[Typhoeus.get(url['/boom'], fresh)],
    seen[Typhoeus.post(url['/slow?times=100'], timeout_ms: 50)],
    error_of { Timeout.timeout(0.3) { Typhoeus.post(url['/slow?times=100']) } },
    Typhoeus.get(url['/nowhere']).then { |response| [response.code, response.success?] },
    error_of { buggy.run },
    seen[enough.run],
  ]
end

a_case 'typhoeus', def typhoeus_refused(_)
  Typhoeus.get("#{NOBODY}?case=typhoeus_refused").then { |response| [response.code, response.return_code] }
end

a_case 'typhoeus', def typhoeus_http2(url)
  json, echo, trailers, refused, half = %w[/json /echo /trailers /refused /half].map { |path| over_http2(url[path]) }
  over = { http_version: :httpv2_prior_knowledge }
  [
    Typhoeus.get(json, over).then { |response| [response.code, response.http_version, response.body] },
    Typhoeus.post(echo, headers: { 'x-id' => '7' }, body: 'ab', **over).body,
    Typhoeus.get(trailers, over).body,
    [refused, half].map { |one| Typhoeus.post(one, over).then { |response| [response.return_code, response.body] } },
  ]
end

a_case 'curb', def curb(url)
  size = 0
  easy = Curl::Easy.new
  multi = Curl::Multi.new
  one, two = %w[/json /gzip].map { |path| Curl::Easy.new(url[path].to_s) }
  multi.add(one)
  multi.add(two)
  [
    Curl.get(url['/json'].to_s, a: 'ü').then { |response| [response.response_code, response.content_type, response.body_str, response.header_str.lines.first] },
    Curl.post(url['/echo'].to_s, a: 'b').body_str,
    Curl.put(url['/echo'].to_s, 'ü').body_str,
    easy.tap { easy.url = url['/echo'].to_s }.http_post('one', 'two') && easy.body_str,
    easy.tap { easy.url = url['/json'].to_s }.http_head && [easy.response_code, easy.body_str],
    Curl::Easy.perform(url['/moved'].to_s) { |curl| curl.follow_location = true }.then { |curl| [curl.redirect_count, curl.last_effective_url, curl.body_str] },
    Curl::Easy.perform(url['/gzip'].to_s) { |curl| curl.encoding = 'gzip' }.body_str,
    Curl::Easy.perform(url['/big?kb=100'].to_s) { |curl| curl.on_body { |piece| piece.bytesize.tap { |more| size += more } } }.response_code,
    size,
    [multi.perform, one.body_str, two.body_str.bytesize],
  ]
end

a_case 'curb', def curb_fails(url)
  slow = url['/slow?times=100'].to_s
  told = []
  tell = %i[on_success on_failure on_missing on_complete]
  [
    error_of { Curl::Easy.new(url['/boom'].to_s).perform },
    error_of { Curl::Easy.new(slow).tap { |curl| curl.timeout_ms = 50 }.http_post }[0],
    # Up to 1.2 it doesn't end after that, and neither does the process.
    Curl::CURB_VERSION >= '1.3' && error_of { Timeout.timeout(0.3) { Curl::Easy.new(slow).http_post } },
    error_of { Curl::Easy.new(url['/nowhere'].to_s).tap { |curl| tell.each { |name| curl.__send__(name) { told << name } } }.perform },
    told,
    error_of { Curl::Easy.perform(url['/big?kb=2000'].to_s) { |curl| curl.on_body { 0 } } }[0],
    error_of { Curl::Easy.perform(url['/big?kb=2000'].to_s) { |curl| curl.on_body { raise 'a bug of the app' } } },
  ]
end

a_case 'curb', def curb_refused(_)
  error_of { Curl::Easy.perform("#{NOBODY}?case=curb_refused") }[0]
end

a_case 'curb', def curb_http2(url)
  # 5: without asking first whether the server can do it, for which Curb has no name.
  over = ->(path) { Curl::Easy.new(over_http2(url[path]).to_s) { |curl| curl.setopt(Curl::CURLOPT_HTTP_VERSION, 5) } }
  [
    over['/json'].tap { |easy| easy.perform }.then { |easy| [easy.response_code, easy.body_str, easy.header_str.lines.first] },
    over['/echo'].tap { |easy| easy.headers['x-id'] = '7' }.tap { |easy| easy.http_post('ab') }.body_str,
    over['/trailers'].tap { |easy| easy.perform }.body_str,
    %w[/refused /half].map { |path| error_of { over[path].http_post }[0] },
  ]
end

# ---------------------------------------------------------------------------
# Threads, fibers and tasks
# ---------------------------------------------------------------------------

a_case def in_threads(url)
  threads = Array.new(2) { |i| Thread.new(i, run: 1) { |n, run:| [n, run, Net::HTTP.get(url['/json'])] } }
  threads.map(&:value)
end

a_case def in_an_enumerator(url)
  Enumerator.new { |all| all << Net::HTTP.get(url['/json']) }.next
end

a_case 'concurrent', def in_a_pool(url)
  pool = Concurrent::FixedThreadPool.new(1)
  seen = Queue.new
  pool.post(1, 2) { |*args| seen << args << Net::HTTP.get(url['/json']) }
  Array.new(2) { seen.pop }
ensure
  pool&.shutdown
end

a_case 'async', def in_tasks(url)
  Async { |task| Array.new(2) { task.async { Net::HTTP.get(url['/json']) } }.map(&:wait) }.wait
end

# ---------------------------------------------------------------------------
# Servers. What they are asked for has them make a call.
# ---------------------------------------------------------------------------

def ask(port, *paths)
  paths.map do |path|
    response = Net::HTTP.get_response(URI("http://127.0.0.1:#{port}#{path}"))
    [response.code, response['x-two'], response.body]
  end
end

# A body that makes its calls while the server reads it.
Later = Struct.new(:urls) do
  def each
    urls.each { |url| yield Net::HTTP.get(url) }
  end
end

# A thread that is at work before the one that started it goes on. That can happen with any.
class Eager < Thread
  def initialize(*)
    super
    sleep(0.02)
  end
end

def app_for(url)
  lambda do |env|
    case env['PATH_INFO']
    when '/now' then [200, { 'content-type' => 'text/plain', 'x-two' => 'a, b' }, [Net::HTTP.get(url['/json'])]]
    when '/later' then [200, { 'content-type' => 'text/plain' }, Later.new([url['/json'], url['/terse']])]
    when '/in-a-thread' then [200, { 'content-type' => 'text/plain' }, [Eager.new { Net::HTTP.get(url['/gzip']) }.value]]
    end
  end
end

def on_puma(app, *paths)
  server = Puma::Server.new(app, nil, min_threads: 1, max_threads: 1, log_writer: Puma::LogWriter.null)
  port = server.add_tcp_listener('127.0.0.1', 0).addr[1]
  server.run
  ask(port, *paths)
ensure
  server&.stop(true)
end

a_case 'puma', 'puma/server', def puma(url)
  on_puma(app_for(url), '/now?in=puma', '/later?in=puma', '/in-a-thread?in=puma')
end

a_case 'webrick', def webrick(url)
  server = WEBrick::HTTPServer.new(Port: 0, BindAddress: '127.0.0.1', Logger: WEBrick::Log.new(File::NULL), AccessLog: [])
  server.mount_proc('/now') { |_, response| response.body = Net::HTTP.get(url['/json']) }
  server.mount_proc('/later') do |_, response|
    response.chunked = true
    response.body = proc { |out| out.write(Net::HTTP.get(url['/terse'])) }
  end
  thread = Thread.new { server.start }
  ask(server.listeners[0].addr[1], '/now?in=webrick', '/later?in=webrick', '/nowhere?in=webrick').map { |seen| seen[0..1] + [seen[2][0, 20]] }
ensure
  server&.shutdown
  thread&.join
end

a_case 'sinatra/base', 'puma/server', def sinatra(url)
  app = Class.new(Sinatra::Base) { get('/users/:name') { params['name'] + Net::HTTP.get(url['/json']) } }
  on_puma(app, '/users/a%20b?in=sinatra')
end

# Not on a server that is known.
a_case 'sinatra/base', 'rack/mock', def sinatra_alone(url)
  app = Class.new(Sinatra::Base) { get('/') { Net::HTTP.get(url['/json']) } }
  Rack::MockRequest.new(app).get('http://app.test/?in=sinatra_alone').body
end

def rails_app
  @rails_app ||= begin
    root = Dir.mktmpdir # it looks for its settings there
    at_exit { Dir.rmdir(root) }
    app = Class.new(Rails::Application) do
      config.root = root
      config.eager_load = false
      config.logger = Logger.new(nil)
      config.secret_key_base = 'none'
      config.hosts.clear
    end
    app.initialize!
    app.routes.draw { get '/orders/:id' => ->(env) { [200, { 'content-type' => 'text/plain' }, [Net::HTTP.get(URI(env['HTTP_X_ASK']))]] } }
    app
  end
end

a_case 'rails', 'action_controller/railtie', 'puma/server', def rails(url)
  app = rails_app
  on_puma(->(env) { app.call(env.merge('HTTP_X_ASK' => url['/json'].to_s)) }, '/orders/7?in=rails')
end

a_case 'falcon', 'async/http/endpoint', def falcon(url)
  Sync do |task|
    endpoint = Async::HTTP::Endpoint.parse('http://127.0.0.1:0')
    bound = endpoint.bound
    server = Falcon::Server.new(Falcon::Server.middleware(app_for(url), verbose: false, cache: false), bound, protocol: endpoint.protocol, scheme: endpoint.scheme)
    running = task.async { server.run }
    port = bound.sockets[0].local_address.ip_port
    # At the same time, in one thread.
    %w[/now /later].map { |path| task.async { ask(port, "#{path}?in=falcon")[0] } }.map(&:wait)
  ensure
    running&.stop
    bound&.close
  end
end

# ---------------------------------------------------------------------------
# gRPC, with a server in this process
# ---------------------------------------------------------------------------

HAS_GRPC = there?('grpc')

if HAS_GRPC
  # Made of ../shop.proto by grpc_tools_ruby_protoc.
  $LOAD_PATH.push(__dir__)
  require 'shop_services_pb'
  Product, Wanted = Shop::V1::Product, Shop::V1::ProductRequest
  SHOE = Product.new(
    id: '7', name: 'Shoe ü', price: Shop::V1::Price.new(cents: 9_007_199_254_740_993, currency: 'EUR'), tags: %w[new red],
    kind: :SHOE, weight: 0.5, image: "\x00\xff".b, sizes: { 'm' => 3 }
  )

  class ShopServer < Shop::V1::Shop::Service
    def initialize(url)
      super()
      @url = url
    end

    def get_product(request, call)
      Net::HTTP.get(@url['/json'])
      case request.id
      when 'none' then raise GRPC::NotFound.new('no such product: ü', { 'x-reason' => 'unknown' })
      when 'oops' then raise 'a bug of the server'
      when 'late' then sleep(0.5) # longer than the client waits
      end
      call.output_metadata['x-took'] = '3ms'
      call.send_initial_metadata('x-server' => 'one', 'x-bin' => "\x00\xff".b)
      request.id == '7' ? SHOE : Product.new(id: request.id)
    end

    # The server makes the calls while it sends.
    def list_products(request, _call)
      Enumerator.new do |products|
        %w[1 2].each do |id|
          Net::HTTP.get(@url['/terse'])
          products << Product.new(id: id)
        end
        # It only notices that the client is gone when it has more to send.
        (3..500).each { |i| sleep(0.01) && products << Product.new(id: i.to_s) } if request.id == 'endless'
      end
    end

    def add_products(call)
      count = call.each_remote_read.sum { 1 }
      Thread.new { Net::HTTP.get(@url['/gzip']) }.join
      Shop::V1::Summary.new(count: count)
    end

    def chat(products, _call)
      products
    end
  end
end

def with_shop(url)
  # Enough threads for streams that the client has left and the server is still at.
  server = GRPC::RpcServer.new(pool_size: 16, poll_period: 1)
  port = server.add_http2_port('127.0.0.1:0', :this_port_is_insecure)
  server.handle(ShopServer.new(url))
  running = Thread.new { server.run }
  server.wait_till_running
  yield Shop::V1::Shop::Stub.new("127.0.0.1:#{port}", :this_channel_is_insecure)
ensure
  server.stop
  running.join
end

def status_of
  yield
rescue GRPC::BadStatus => error
  [error.class.name, error.code, error.details, error.metadata.reject { |name, _| name.start_with?('grpc') }]
end

a_case HAS_GRPC, def grpc(url)
  mine = { metadata: { 'x-case' => 'grpc', 'x-bin' => "\x00\xff".b } }
  with_shop(url) do |shop|
    call = shop.get_product(Wanted.new(id: '7'), return_op: true, **mine)
    [
      call.execute == SHOE, call.metadata, call.trailing_metadata, call.status.code,
      status_of { shop.get_product(Wanted.new(id: 'none'), mine) },
      status_of { shop.get_product(Wanted.new(id: 'oops'), mine) },
      shop.list_products(Wanted.new, mine).map(&:id),
      shop.add_products(%w[1 2].map { |id| Product.new(id: id) }, mine).count,
      shop.chat(%w[1 2].map { |id| Product.new(id: id) }, mine).map(&:id),
      shop.chat([], mine).to_a,
    ]
  end
end

# Calls that end before their time, or don't get to the server.
a_case HAS_GRPC, def grpc_half_way(url)
  mine = { metadata: { 'x-case' => 'grpc_half_way' } }
  broken = Enumerator.new do |products|
    products << Product.new(id: '1')
    raise KeyError, 'a bug of the app'
  end
  with_shop(url) do |shop|
    begun = shop.list_products(Wanted.new(id: 'endless'), return_op: true, **mine)
    [
      shop.list_products(Wanted.new(id: 'endless'), mine).first.id,
      [begun.execute.next.id, begun.cancel.class, begun.cancelled?],
      error_of { shop.list_products(Wanted.new(id: 'endless'), mine) { raise 'a bug of the app' } },
      error_of { shop.add_products(broken, mine) },
      error_of { shop.get_product('no message', mine) },
      status_of { shop.get_product(Wanted.new(id: 'late'), deadline: Time.now + 0.2, **mine) }[0, 2],
    ]
  end
end

a_case HAS_GRPC, def grpc_refused(_url)
  mine = { metadata: { 'x-case' => 'grpc_refused' } }
  channel = GRPC::Core::Channel.new("#{NOBODY.host}:#{NOBODY.port}", {}, :this_channel_is_insecure)
  shop = Shop::V1::Shop::Stub.new('another name', :this_channel_is_insecure, channel_override: channel)
  [
    status_of { shop.get_product(Wanted.new(id: '7'), mine) }[0, 2],
    status_of { shop.list_products(Wanted.new(id: '8'), mine).to_a }[0, 2],
    status_of { shop.add_products([Product.new(id: '9')], mine) }[0, 2],
    status_of { shop.chat([Product.new(id: '10')], mine).to_a }[0, 2],
    error_of { shop.get_product(Wanted.new, metadata: { 'X-Upper' => 'no' }) },
    [channel.close, error_of { shop.get_product(Wanted.new, mine) }],
  ]
end

# Before Ruby 4.0 Net::HTTP doesn't work in there. It is the last one, as with a
# Ractor `require` gets a part of its own, which Zeitwerk doesn't expect when it is loaded.
# On Windows a Ractor hangs as soon as it has to stop the others, for a garbage
# collection for example, while a thread of theirs sleeps.
a_case RUBY_VERSION >= '4.0' && !Gem.win_platform?, def in_a_ractor(url)
  Ractor.new(url['/json'].to_s.freeze) { |one| Net::HTTP.get(URI(one)) }.value
end

def error_of
  yield
rescue StandardError, LoadError => error
  $last_error = error
  [error.class.name, error.message]
end

# What the app sees in a case, or the error it gets.
def seen_in(name)
  seen = error_of { __send__(name, CASES[name]) }
  # Another port each time, and addresses of objects.
  seen.inspect.gsub(HOST, 'HOST').gsub(/0x\h+/, '0x')
end

if $0 == __FILE__
  names = ARGV.empty? ? CASES.keys : ARGV.map(&:to_sym)
  names.each { |name| puts "#{name} #{seen_in(name)}" }
end
