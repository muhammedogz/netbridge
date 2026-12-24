# frozen_string_literal: true

# Makes a call, and then ends in the way that is asked for: ruby ends.rb <way>
require 'net/http'
require 'rbconfig'

ORIGIN = ENV.fetch('ORIGIN')
$stdout.sync = true

def call(name, path = '/json')
  Net::HTTP.get(URI("#{ORIGIN}#{path}?#{name}"))
end

def by_an_error
  raise 'not handled'
end

def by_exit
  exit 5
end

def by_a_text
  abort 'good bye'
end

def at_once
  exit! 3
end

def by_ctrl_c
  raise Interrupt
end

def by_a_signal
  Process.kill(:TERM, Process.pid)
  sleep
end

def by_force
  Process.kill(:KILL, Process.pid)
  sleep
end

def with_a_call_in_a_handler
  trap(:TERM) do
    call('in-the-handler')
    exit 6
  end
  Process.kill(:TERM, Process.pid)
  sleep
end

def with_a_call_at_the_end
  at_exit { call('at-the-end') }
end

def with_a_call_that_goes_on
  uri = URI(ORIGIN)
  answered = Queue.new
  Thread.new do
    Net::HTTP.start(uri.host, uri.port) do |http|
      http.request_get('/slow?goes-on') do |response|
        answered << true
        response.read_body
      end
    end
  end
  answered.pop
end

# In the middle of a response.
def with_an_open_connection
  uri = URI(ORIGIN)
  Net::HTTP.start(uri.host, uri.port) { |http| http.request_get('/slow?open') { |response| response.read_body { exit 7 } } }
end

def as_another_program
  exec(RbConfig.ruby, '-rnet/http', '-e', 'puts Net::HTTP.get(URI(ARGV[0]))', "#{ORIGIN}/json?another")
end

def with_a_program
  puts system(RbConfig.ruby, '-rnet/http', '-e', 'puts Net::HTTP.get(URI(ARGV[0]))', "#{ORIGIN}/json?program")
end

def with_children
  uri = URI(ORIGIN)
  Net::HTTP.start(uri.host, uri.port) do |http|
    child = fork do
      call('child')
      fork { call('grandchild') }
      Process.wait
      exit 4
    end
    http.get('/json?parent')
    Process.wait(child)
    puts $?.exitstatus
    # This one leaves without a word.
    Process.wait(fork { call('quick'); exit!(0) })
  end
  call('after')
end

call('before')
# This runs after all that is registered later.
at_exit { call('at-the-very-end') } if ARGV[0] == 'with_a_call_at_the_end'
__send__(ARGV[0])
