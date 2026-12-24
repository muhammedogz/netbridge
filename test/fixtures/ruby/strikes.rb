# frozen_string_literal: true

# A timeout of the app can strike at any moment. While the agent is at work it
# has to wait, and strikes right after. Has one strike at many of the lines of
# the agent, each in a call of its own, and prints what the app gets if that is
# not the timeout.
#
#     ruby strikes.rb [client]
require 'uri'

Warning[:experimental] = false # which async has, or one of its gems

class Strike < Exception # rubocop:disable Lint/InheritException
end

CLIENTS = {
  'net/http' => ->(url) { Net::HTTP.post(URI(url), 'sent').body },
  'excon' => ->(url) { Excon.post(url, body: 'sent').body },
  'http' => ->(url) { HTTP.post(url, body: 'sent').to_s },
  'httpclient' => ->(url) { HTTPClient.new.post(url, 'sent').body },
  'httpx' => ->(url) { HTTPX.post(url, body: 'sent').to_s },
  'async/http/internet' => ->(url) { Sync { ask_internet(url) } },
  'typhoeus' => ->(url) { Typhoeus.post(url, body: 'sent').body },
  'typhoeus:hydra' => ->(url) { ask_hydra(url) },
  'curb' => ->(url) { Curl::Easy.http_post(url, 'sent').body_str },
  'curb:multi' => ->(url) { ask_multi(url) },
}.freeze
POINTS = 60

def ask_internet(url)
  internet = Async::HTTP::Internet.new
  internet.post(url, [], 'sent').read
ensure
  internet.close # which waits for the end of all that it has begun
end

def ask_hydra(url)
  hydra = Typhoeus::Hydra.new
  request = Typhoeus::Request.new(url, method: :post, body: 'sent')
  hydra.queue(request)
  hydra.run
  request.response.body
end

def ask_multi(url)
  multi = Curl::Multi.new
  easy = Curl::Easy.new(url)
  easy.post_body = 'sent'
  multi.add(easy)
  multi.perform
  easy.body_str
end

# Knows whether the agent holds back what strikes.
module Held
  def quiet(*)
    $held += 1
    super
  ensure
    $held -= 1
  end
end
$held = 0
NetbridgeAgent.singleton_class.prepend(Held)

# If something hangs, say where. The test waits for longer than that.
Thread.new do
  sleep 90
  $stderr.puts("it hangs, after a strike at #{$at}", *Thread.list.flat_map { |thread| [thread.inspect, *thread.backtrace] })
  exit! 1
end

# Runs the block, and strikes at that line of the agent. Returns how many there were.
def strike_at(number)
  app = Thread.current
  lines = 0
  trace = TracePoint.new(:line) do |point|
    # At other lines async-http doesn't take it well, and those of its own are no better.
    next unless $held > 0 && Thread.current == app && point.path.start_with?('<internal:netbridge/')
    lines += 1
    next if lines != number
    $at = "#{point.path}:#{point.lineno}"
    app.raise(Strike, 'struck')
  end
  trace.enable { yield }
  lines
end

CLIENTS.slice(*(ARGV.empty? ? CLIENTS.keys : ARGV)).each do |client, call|
  begin
    require client[/\A[^:]+/]
  rescue LoadError
    next
  end
  url = "#{ENV['ORIGIN']}/echo?by=#{client}"
  call[url] # the first one has more to do
  lines = strike_at(nil) { call[url] }
  POINTS.times do |i|
    number = 1 + lines * i / POINTS
    begin
      strike_at(number) { call["#{url}&struck=#{number}"] }
      # libcurl doesn't always say the same: a response can come in one piece or in two.
      puts "#{client}: not struck at #{number} of #{lines}" if number < lines * 0.9
    rescue Strike
      next
    rescue Exception => error # rubocop:disable Lint/RescueException
      puts "#{client}: struck at #{number} of #{lines}, got #{error.class}: #{error.message}"
    end
  end
  puts "#{client} answers #{call[url]}"
end
