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
  sleep 90
  $stderr.puts('it hangs', *Thread.list.flat_map { |thread| [thread.inspect, *thread.backtrace] })
  exit! 1
end

# The app's own way leads through these. They pass on what they are given, and leave all else to others.
IN_THE_WAY = [
  /^\.(quiet|look|now|reason|trouble)$/, # which guard the others
  /^Context\./,
  /^(Watch|\w+::WATCHED)#(read|readline|readpartial|gets|write|<<|close|write_all)$/,
  /^Watch\.(refused|hold_back)$/,
  /^On\w+\.(refuse|to_collector)$/,
  /^On\w+\.hold_back$/,
  /^(StandIn|NetHttp::(Through|PutOff)|Inbound::(App|Body))#/,
  /^Inbound\.handle$/,
  /^Exchange#(over\?|waiting\?|diverted\?|mocked\?|refused\?|rule|during)$/,
  /^NetHttp\.(refuse|hold_back|variable)$/,
  /^Grpc::(Rpc#streams|Served#(interrupted|cancelled|closed))$/,
  /^Mocks\.delay$/,
].freeze

OTHER_CLIENTS = %w[excon http_rb httpclient].freeze

# Which cases a method can have nothing to do with, or too little for the time that they take.
def others(shown, turn)
  all = OTHER_CLIENTS.join('|')
  case shown
  when /^(NetHttp|Servers|StandIn|Wire|Mocks)\b/ then /^(grpc|#{all})/
  when /^(Watch|On[EH]\w+)\b/ then /^(?!#{all}|get_response)/
  when /^(Grpc|Protos)\b/ then /^(?!grpc|get_response)/
  else
    # These have little to do with who sends a request, so one of the other clients is enough each time.
    one = OTHER_CLIENTS[turn % OTHER_CLIENTS.size]
    /^(#{'grpc_half_way$|' unless shown.start_with?('Call')}(?!#{one}$)(#{all}))/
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

# Every method there is: what it belongs to, its name, and one to show.
def methods_of(part, prefix = '')
  own = [[part.singleton_class, "#{prefix}."], [part, "#{prefix}#"]].flat_map do |owner, start|
    names = owner.instance_methods(false) + owner.private_instance_methods(false)
    # With `quietly` there are two, and the one that does the work is called _name.
    names.sort.reject { |name| names.include?(:"_#{name}") }.map { |name| [owner, name, start + name.to_s.sub(/\A_/, '')] }
  end
  parts = part.constants(false).sort.map { |name| [name, part.const_get(name)] }
  parts.select! { |name, value| value.is_a?(Module) && value.name.to_s.end_with?("NetbridgeAgent::#{"#{prefix}::" unless prefix.empty?}#{name}") }
  own + parts.flat_map { |name, value| methods_of(value, prefix.empty? ? name.to_s : "#{prefix}::#{name}") }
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
  seen = without(owner, name) { some.map { |one| [one, seen_in(one)] }.to_h }
  tried += 1
  idle << shown if $hits.zero?
  seen[:get_response] = seen_in(:get_response) if seen[:get_response] == expected[:get_response] # once more, with nothing broken
  seen.each { |one, what| puts "#{shown} fails: #{one} is #{what[0, 200]}, not #{expected[one][0, 200]}" if what != expected[one] }
end
start_over(false)
names.each do |name|
  seen = seen_in(name)
  puts "after all of that #{name} is #{seen[0, 200]}, not #{expected[name][0, 200]}" if seen != expected[name]
end
puts "tried #{tried} methods, #{idle.size} of them are not called in the cases"
$stderr.puts(idle.join(' ')) if ENV['SHOW']
