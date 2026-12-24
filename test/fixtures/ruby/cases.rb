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
  session(read_timeout: 0.03) { |http| http.post(url['/slow'].request_uri, '') }
end

a_case def out_of_time(url)
  Timeout.timeout(0.05) { Net::HTTP.post(url['/slow'], '') }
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

def app_for(url)
  lambda do |env|
    case env['PATH_INFO']
    when '/now' then [200, { 'content-type' => 'text/plain', 'x-two' => 'a, b' }, [Net::HTTP.get(url['/json'])]]
    when '/later' then [200, { 'content-type' => 'text/plain' }, Later.new([url['/json'], url['/terse']])]
    when '/in-a-thread' then [200, { 'content-type' => 'text/plain' }, [Thread.new { Net::HTTP.get(url['/gzip']) }.value]]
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
