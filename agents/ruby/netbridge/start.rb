# frozen_string_literal: true

# netbridge in a Ruby process: tells the collector about its HTTP calls, in the
# way that docs/agents.md describes.
#
# One rule goes for everything in here: the app must not notice. Whatever goes
# wrong in this code, a call is made as if it weren't there. And no file of
# another library is loaded, not even one that comes with Ruby: with it Bundler
# could no longer load the version that the app wants.

AGENT = self

# What is to be patched once the app has loaded it, and the part of ours that does.
HOOKS = {
  '/net/http.rb' => :NetHttp,
  '/puma/server.rb' => :Servers,
  '/rack/handler/puma.rb' => :Servers,
  '/unicorn/http_server.rb' => :Servers,
  '/pitchfork/http_server.rb' => :Servers,
  '/webrick/httpserver.rb' => :Servers,
  '/rackup/handler/webrick.rb' => :Servers,
  '/protocol/rack/adapter/generic.rb' => :Servers,
  '/thin/connection.rb' => :Servers,
  '/rails/engine.rb' => :Servers,
  '/sinatra/base.rb' => :Servers,
  '/concurrent/executor/ruby_executor_service.rb' => :Tasks,
  '/concurrent/executor/serialized_execution.rb' => :Tasks,
  '/src/ruby/lib/grpc.rb' => :Grpc,
  '/lib/excon.rb' => :OnExcon,
  '/lib/http.rb' => :OnHttpRb,
  '/lib/httpclient.rb' => :OnHttpclient,
  '/lib/httpx.rb' => :OnHttpx,
  '/lib/async/http/client.rb' => :OnAsyncHttp,
  '/lib/ethon.rb' => :OnEthon,
  '/lib/typhoeus.rb' => :OnEthon,
  '/lib/curl.rb' => :OnCurb,
  '/lib/em-http.rb' => :OnUnseen,
  '/lib/net-http2.rb' => :OnUnseen,
  '/lib/patron.rb' => :OnUnseen,
  '/timeout.rb' => :OnTimeout,
}.freeze
ENDS = HOOKS.keys.freeze

# The files of a part, and of what it is built on.
FILES = {
  NetHttp: %w[json link stack context calls mocks wire attempt exchange stand_in on_net_http],
  Servers: %w[json link stack context calls stand_in inbound on_tasks on_servers],
  Tasks: %w[context on_tasks],
  Grpc: %w[json link stack context calls mocks wire attempt exchange protos stand_in inbound on_tasks on_grpc],
  OnExcon: %w[json link stack context calls mocks wire attempt exchange watch on_excon],
  OnHttpRb: %w[json link stack context calls mocks wire attempt exchange watch on_http_rb],
  OnHttpclient: %w[json link stack context calls mocks wire attempt exchange watch on_httpclient],
  OnHttpx: %w[json link stack context calls mocks wire attempt watch on_httpx],
  OnAsyncHttp: %w[json link stack context calls mocks attempt watch on_async_http],
  OnEthon: %w[json link stack context calls mocks wire attempt exchange watch transfer on_ethon],
  OnCurb: %w[json link stack context calls mocks wire attempt exchange watch transfer on_curb],
  OnUnseen: %w[json link on_unseen],
  OnTimeout: %w[on_timeout],
}.freeze

# Kept from the start, as Timecop and the like put something of their own in its place.
::Process.singleton_class.__send__(:alias_method, :_netbridge_clock_gettime, :clock_gettime)

NEVER = { Object => :never }.freeze

# Where a thread has the timeout that Ruby throws in it right now, see OnTimeout.
THROWN = :netbridge_thrown

# The folder that the process started in. The app may go to another one later.
START = begin
  Dir.pwd
rescue SystemCallError
  '/' # it is gone
end.freeze

# Methods of others are patched in place, under a name that they keep for it.
# Module#prepend would be simpler. But a library that patches the same method the
# old way would call itself without end.
module Patch
  class << self
    # Keeps these methods as `_netbridge_…`, for those that are about to replace them.
    def keep(owner, *names)
      names.each do |name|
        owner.__send__(:alias_method, name_of(name), name)
        owner.__send__(:private, name_of(name))
      end
    end

    # Whether it has these methods, and as they were.
    def possible?(owner, *names)
      names.all? { |name| (owner.method_defined?(name) || owner.private_method_defined?(name)) && !kept?(owner, name) }
    end

    def kept?(owner, name)
      owner.private_method_defined?(name_of(name))
    end

    private

    def name_of(name)
      :"_netbridge_#{name}"
    end
  end
end

# For classes and modules whose methods must not raise an error.
module Quiet
  # Has a method return `otherwise` where it would raise one. All that it tells the collector goes out at once.
  def quietly(name, otherwise = nil)
    plain = :"_#{name}"
    alias_method plain, name
    # Not with a block: another Ractor couldn't call that.
    class_eval("def #{name}(*args) AGENT.quiet(#{otherwise.inspect}) { Link.together { #{plain}(*args) } } end", '<internal:netbridge/start.rb>', __LINE__)
    private plain
  end
end

class << self
  # Seconds from a clock that never jumps, or from another one.
  def now(clock = Process::CLOCK_MONOTONIC)
    Process._netbridge_clock_gettime(clock)
  end

  # Called in place of an error, which would be the app's to handle.
  def trouble(error)
    text = "[netbridge] error in the Ruby agent: #{error.message} (#{error.class})\n#{error.backtrace.join("\n")}\n"
    IO.for_fd(2, 'w', autoclose: false).syswrite(text) if ENV['NETBRIDGE_DEBUG']
  end

  # Why the app doesn't get what it asked for. Nil if Ruby throws a timeout, which is no error yet.
  def reason
    Thread.current.status == 'aborting' ? 'the thread was stopped' : $!
  end

  # What changes over time. Each Ractor has its own: it can't use the variables of a module.
  if defined?(::Ractor)
    def state
      ::Ractor.current[:netbridge] ||= { links: [], files: {}, ports: {} }
    end
  else
    def state
      @state ||= { links: [], files: {}, ports: {} }
    end
  end

  # What the block returns, or `otherwise` if it raises an error. A timeout of
  # the app doesn't stop it halfway, but strikes right after.
  def quiet(otherwise = nil)
    Thread.handle_interrupt(NEVER) do
      begin
        alone { yield }
      rescue StandardError, ScriptError, SystemStackError => error
        trouble(error)
        otherwise
      end
    end
  end

  # Has no other fiber get a turn before the block is done. From Ruby 4.0 on a
  # scheduler gives one to another when a timeout strikes that is held back, and
  # the loop of async, which finds the same timeout, ends without the others.
  if Fiber.respond_to?(:blocking)
    def alone(&block)
      Fiber.blocking(&block)
    end
  else
    def alone
      yield
    end
  end

  # Patches what has been loaded since the last time.
  def look
    features = $LOADED_FEATURES
    return if features.size == @seen && features.last.equal?(@last)
    quiet do
      LOCK.synchronize do
        # From the start if there are others in front than there were.
        @seen = 0 unless @seen <= features.size && features[@seen - 1].equal?(@last)
        while @seen < features.size
          feature = @last = features[@seen]
          @seen += 1
          patch(ENDS.find { |ending| feature.end_with?(ending) }) if feature.end_with?(*ENDS)
        end
      end
    end
  rescue StandardError => error # only in a Ractor
    trouble(error)
  end

  def close
    %i[OnCurb Link].each { |name| quiet { const_get(name).close if const_defined?(name, false) } }
  end

  private

  def patch(ending)
    quiet do
      part = HOOKS[ending]
      FILES[part].each { |name| add(name) }
      const_get(part).patch(ending)
    end
  end

  def add(name)
    return if @added.include?(name)
    @added << name
    module_eval(File.read("#{FOLDER}/#{name}.rb", encoding: 'UTF-8'), "<internal:netbridge/#{name}.rb>", 1)
  end
end

state[:main] = true

LOCK = Mutex.new
@added = []
@seen = 0
@last = nil

# What is registered first runs last: the app may make calls in handlers of its own.
at_exit { AGENT.close }

# Whatever loads a file goes through `require`, or loads others that do. It comes
# in two: as a method of every object, and for `Kernel.require`.
#
# RubyGems puts one of its own in front, which calls that of Ruby by another
# name. Bundler replaces the one of RubyGems. If it has done so already, that is
# where to look. If it is yet to come, only what is behind that stays.
ruby = ::Kernel.private_method_defined?(:gem_original_require) ? :gem_original_require : :require
followed = [[::Kernel, ruby, :_netbridge_require], [::Kernel.singleton_class, :require, :_netbridge_require]]
unless ruby == :require || ::Kernel.instance_method(:require).source_location.to_s.include?('/rubygems/core_ext/')
  followed << [::Kernel, :require, :_netbridge_first_require]
end
followed.each do |owner, name, kept|
  owner.__send__(:alias_method, kept, name)
  # A backtrace has it as `require`, whatever it is called by.
  loader = Module.new
  loader.module_eval("def require(path) loaded = #{kept}(path); AGENT.look; loaded end", '<internal:netbridge/start.rb>', __LINE__)
  owner.__send__(:define_method, name, loader.instance_method(:require))
  owner.__send__(:private, kept)
  owner.__send__(:private, name) if owner == ::Kernel
end

look
