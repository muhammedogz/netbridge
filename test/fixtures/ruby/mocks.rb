# frozen_string_literal: true

# Calls that mock rules apply to, by each client. Prints what the app gets.
Warning[:experimental] = false # which async has, or one of its gems
require_relative 'cases'

def by_net_http(url, body, timeout)
  Net::HTTP.start(url.host, url.port, use_ssl: url.scheme == 'https', read_timeout: timeout) do |http|
    response = http.post(url.request_uri, body, 'Origin' => 'http://app.test')
    [response.code, response['x-mock'], response.body]
  end
end

def by_persistent(url, body, timeout)
  http = Net::HTTP::Persistent.new
  http.read_timeout = timeout
  response = http.request(url, Net::HTTP::Post.new(url).tap { |request| request.body = body })
  [response.code, response['x-mock'], response.body]
ensure
  http&.shutdown
end

def by_faraday(url, body, timeout)
  response = Faraday.new(request: { read_timeout: timeout }).post(url, body)
  [response.status, response.headers['x-mock'], response.body]
end

def by_httparty(url, body, timeout)
  response = HTTParty.post(url, body: body, read_timeout: timeout, format: :plain)
  [response.code, response.headers['x-mock'], response.body]
end

def by_rest_client(url, body, timeout)
  request = { method: :post, url: url.to_s, payload: body, read_timeout: timeout }
  response = RestClient::Request.execute(request) { |any| any } # without a block it raises an error for a status
  [response.code, response.headers[:x_mock], response.body]
end

# The connection of these has been used before, so it is there when a rule applies.
def used?(url)
  url.host == ORIGIN.host
end

def by_excon(url, body, timeout)
  connection = Excon.new("#{url.scheme}://#{url.host}:#{url.port}", persistent: true, read_timeout: timeout)
  connection.get(path: '/json') if used?(url)
  response = connection.post(path: url.request_uri, body: body)
  [response.status, response.headers['x-mock'], response.body]
ensure
  connection&.reset
end

def by_http_rb(url, body, timeout)
  HTTP.timeout(connect: 5, read: timeout).persistent("#{url.scheme}://#{url.host}:#{url.port}") do |http|
    http.get('/json').flush if used?(url)
    response = http.post(url.request_uri, body: body)
    [response.code, response.headers['x-mock'], response.to_s]
  end
end

def by_httpclient(url, body, timeout)
  client = HTTPClient.new
  client.receive_timeout = timeout
  client.get("#{ORIGIN}/json") if used?(url)
  response = client.post(url, body)
  [response.status, response.headers['x-mock'] || response.headers['X-Mock'], response.body]
ensure
  client&.reset_all
end

def by_httpx(url, body, timeout)
  HTTPX.with(timeout: { read_timeout: timeout }).wrap do |http|
    http.get("#{ORIGIN}/json") if used?(url)
    response = http.post(url, body: body)
    raise response.error if response.is_a?(HTTPX::ErrorResponse)
    [response.status, response.headers['x-mock'], response.to_s]
  end
end

def by_async_http(url, body, timeout)
  seen = with_async_http(URI.join(url, '/'), timeout: timeout) do |client|
    client.get('/json').read if used?(url)
    response = client.post(url.request_uri, {}, [body])
    [response.status, response.headers['x-mock']&.first, response.read]
  rescue StandardError => error # which Async would complain of in the log
    error
  end
  seen.is_a?(StandardError) ? raise(seen) : seen
end

def by_typhoeus(url, body, timeout)
  Typhoeus.get("#{ORIGIN}/json") if used?(url)
  response = Typhoeus.post(url, body: body, timeout_ms: (timeout * 1000).to_i)
  return [response.return_code] unless response.return_code == :ok
  [response.code, response.headers['x-mock'], response.body]
end

def by_hydra(url, body, timeout)
  Typhoeus.get("#{ORIGIN}/json") if used?(url)
  request = Typhoeus::Request.new(url, method: :post, body: body, timeout_ms: (timeout * 1000).to_i)
  Typhoeus::Hydra.new.tap { |hydra| hydra.queue(request) }.run
  response = request.response
  return [response.return_code] unless response.return_code == :ok
  [response.code, response.headers['x-mock'], response.body]
end

def by_curb(url, body, timeout)
  easy = Curl::Easy.new("#{ORIGIN}/json")
  easy.perform if used?(url)
  easy.url = url.to_s
  easy.timeout_ms = (timeout * 1000).to_i
  easy.http_post(body)
  [easy.response_code, easy.header_str[/^x-mock: (\w+)/i, 1], easy.body_str]
end

CLIENTS = {
  net_http: true,
  persistent: defined?(Net::HTTP::Persistent),
  faraday: defined?(Faraday),
  httparty: defined?(HTTParty),
  rest_client: defined?(RestClient),
  excon: defined?(Excon),
  http_rb: defined?(HTTP::Client),
  httpclient: defined?(HTTPClient),
  httpx: defined?(HTTPX),
  async_http: defined?(Async::HTTP),
  typhoeus: defined?(Typhoeus),
  hydra: defined?(Typhoeus),
  curb: defined?(Curl::Easy),
}.select { |_, there| there }.keys

CLIENTS.each do |name|
  [
    ['answer', "#{ORIGIN}/answer?", 5],
    ['nowhere', 'https://nowhere.test/items?', 5],
    ['refuse', "#{ORIGIN}/refuse?", 5],
    ['late', "#{ORIGIN}/echo?a=late&", 5],
    # Long enough for the call before it on the same connection, also on a busy machine.
    ['too-late', "#{ORIGIN}/echo?a=late&", 0.5],
    ['real', "#{ORIGIN}/echo?", 5],
  ].each do |what, url, timeout|
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    seen = begin
      __send__("by_#{name}", URI("#{url}is=#{what}&by=#{name}"), 'sent', timeout).map { |value| value || 'none' }.join(' ')
    rescue StandardError => error
      error.class.name
    end
    # On a busy machine any of them can take long, so only one that is too early says something.
    early = what == 'late' && Process.clock_gettime(Process::CLOCK_MONOTONIC) - start < 0.9
    puts "#{name} #{what} #{'too early ' if early}#{seen}"
  end
end

# An app can use the connection for something else as well. With rules it isn't there yet.
puts "socket #{session { |http| http.instance_variable_get(:@socket).io.remote_address.ip_port == ORIGIN.port }}"
