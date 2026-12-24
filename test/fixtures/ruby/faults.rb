# frozen_string_literal: true

# Has the methods of the agent fail, one after the other, and compares what the
# app sees in the cases of cases.rb with what it sees otherwise.
#
#     ruby faults.rb [part] [of parts]
require_relative 'cases'

AGENT = NetbridgeAgent
Link = AGENT::Link

# If something hangs, say where. The test waits for longer than that.
Thread.new do
  sleep 140
  $stderr.puts('it hangs', *Thread.list.flat_map { |thread| [thread.inspect, *thread.backtrace] })
  exit! 1
end

# The app's own way leads through these. They pass on what they are given, and leave all else to others.
IN_THE_WAY = [
  /^\.(quiet|alone|look|now|reason|trouble)$/, # which guard the others
  /^Context\./,
  /^(Watch|\w+::(WATCHED|RESPONSE|REQUEST))#(read|readline|readpartial|gets|join|finish|write|<<|close|write_all)$/,
  /^Watch\.(refused|hold_back|wait)$/,
  /^On\w+\.(refuse|to_collector)$/,
  /^On\w+\.(hold_back|pause|ask_collector|or_close)$/,
  /^OnHttpx::Attempt#http2$/,
  /^OnAsyncHttp::Attempt#reads$/,
  /^(StandIn|NetHttp::(Through|PutOff)|Inbound::(App|Body))#/,
  /^Inbound\.handle$/,
  /^On(Ethon|Curb)\.(in_libcurl|heard|guarded|in_time|as)$/,
  /^(Attempt|Transfer)#(over\?|waiting\?|diverted\?|mocked\?|refused\?|rule|during|hold_back\?)$/,
  /^NetHttp\.(refuse|hold_back|variable)$/,
  /^Grpc::(Rpc#streams|Served#(interrupted|cancelled|closed))$/,
  /^Mocks\.delay$/,
].freeze

OTHER_CLIENTS = {
  'OnExcon' => 'excon', 'OnHttpRb' => 'http_rb', 'OnHttpclient' => 'httpclient', 'OnHttpx' => 'httpx', 'OnAsyncHttp' => 'async_http',
  'OnEthon' => 'typhoeus', 'OnCurb' => 'curb',
}.freeze
SERVERS = %w[grpc puma webrick falcon sinatra rails].freeze

def one_of(names, turn)
  names[turn % names.size]
end

# Which cases a method can have nothing to do with, or too little for the time that they take.
def others(shown, turn)
  all = OTHER_CLIENTS.values.join('|')
  case shown
  when /^(NetHttp|Servers|StandIn|Wire|Mocks)\b/ then /^(grpc|#{all})/
  when /^(#{OTHER_CLIENTS.keys.join('|')})\b/ then /^(?!#{OTHER_CLIENTS[$1]}|get_response)/
  when /^Transfer\b/ then /^(?!typhoeus|curb|get_response)/
  when /^Watch\b/ then /^(?!excon|http_rb|httpclient|get_response)/
  when /^(Grpc|Protos)\b/ then /^(?!grpc|get_response)/
  when /^(Call|Inbound|Tasks)\b/ then /^(?!#{one_of(OTHER_CLIENTS.values, turn)}$)(#{all})/
  else
    # These have little to do with who sends a request or answers it, so one of each is enough every time.
    /^(?!(#{one_of(OTHER_CLIENTS.values, turn)}|#{one_of(SERVERS, turn)}|grpc_refused)$)(#{all}|#{SERVERS.join('|')})/
  end
end

class Fault < StandardError
end

# A connection that takes nothing at first, so that a thread has to write the rest.
class Busy < Socket
  %i[__sendmsg_nonblock write_nonblock].each do |name|
    define_method(name) do |data, *rest, **options|
      @busy = !@busy && !data.start_with?('POST')
      @busy ? :wait_writable : super(data, *rest, **options)
    end
  end
end

# Every method there is: what it belongs to, its name, and one to show. Those of
# a Struct only have what somebody has put there.
def methods_of(part, prefix = '')
  own = [[part.singleton_class, "#{prefix}."], [part, "#{prefix}#"]].flat_map do |owner, start|
    names = owner.instance_methods(false) + owner.private_instance_methods(false)
    # With `quietly` there are two, and the one that does the work is called _name.
    names.sort.reject { |name| names.include?(:"_#{name}") }.map { |name| [owner, name, start + name.to_s.sub(/\A_/, '')] }
  end
  parts = part.constants(false).sort.map { |name| [name, part.const_get(name)] }
  parts.select! { |name, value| value.is_a?(Module) && !(value < Struct) && value.name.to_s.end_with?("NetbridgeAgent::#{"#{prefix}::" unless prefix.empty?}#{name}") }
  own + parts.flat_map { |name, value| methods_of(value, prefix.empty? ? name.to_s : "#{prefix}::#{name}") }
end

# From where on they are not the same.
def difference(seen, wanted)
  at = (0..seen.size).find { |i| seen[i] != wanted[i] }.to_i
  start = [0, at - 80].max
  "#{'…' if start > 0}#{seen[start, 200]}, not #{'…' if start > 0}#{wanted[start, 200]}"
end

$hits = 0

# Runs the block while that method fails.
def without(owner, name)
  original = owner.instance_method(name)
  hidden = owner.private_method_defined?(name)
  owner.__send__(:define_method, name) do |*|
    $hits += 1
    raise Fault, name.to_s
  end
  yield
ensure
  owner.__send__(:define_method, name, original)
  owner.__send__(:private, name) if hidden
end

# As if the process had just begun.
def start_over(is_busy)
  AGENT.state[:link]&.close
  AGENT.state.merge!(link: nil, links: [], files: {}, ports: {})
  Link.__send__(:remove_const, :Socket) if Link.const_defined?(:Socket, false)
  Link.const_set(:Socket, Busy) if is_busy
end

# Windows keeps the port of a closed connection for two minutes, and has 16,000 of them. With all
# cases for every method they would run out. So each gets a third of the cases there.
SHARE = Gem.win_platform? ? 3 : 1

# On Windows it takes a while until a client knows that nobody listens at a port.
names = CASES.keys.reject { |name| Gem.win_platform? && name.to_s.end_with?('refused') }
part, parts = ARGV.empty? ? [0, 1] : ARGV.map(&:to_i)
expected = names.map { |name| [name, seen_in(name)] }.to_h
jobs = methods_of(AGENT).reject { |_, _, shown| shown.match?(Regexp.union(IN_THE_WAY)) }
jobs = jobs.flat_map { |job| job[2].start_with?('Link') ? [[*job, false], [*job, true]] : [[*job, false]] }
idle = []
tried = 0
jobs.each_slice(parts).map { |some| some[part] }.compact.each_with_index do |(owner, name, shown, is_busy), turn|
  start_over(is_busy)
  $hits = 0
  some = names.grep_v(others(shown, turn)).select.with_index { |one, i| (i + turn) % SHARE == 0 || one == :get_response }
  origins = {}
  seen = without(owner, name) do
    some.map do |one|
      $last_error = nil
      what = seen_in(one)
      origins[one] = $last_error&.backtrace&.first(5) if what != expected[one]
      [one, what]
    end.to_h
  end
  tried += 1
  idle << shown if $hits.zero?
  seen[:get_response] = seen_in(:get_response) if seen[:get_response] == expected[:get_response] # once more, with nothing broken
  seen.each { |one, what| puts "#{shown} fails: #{one} is #{difference(what, expected[one])}", *origins[one] if what != expected[one] }
end
start_over(false)
names.each do |name|
  seen = seen_in(name)
  puts "after all of that #{name} is #{difference(seen, expected[name])}" if seen != expected[name]
end
puts "tried #{tried} methods, #{idle.size} of them are not called in the cases"
$stderr.puts(idle.join(' ')) if ENV['SHOW']
