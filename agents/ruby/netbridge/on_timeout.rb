# frozen_string_literal: true

# Timeout, as it comes with Ruby up to 3.2. When time is up it throws its error
# and raises none, so that no `rescue` of the app can keep it. On the way out
# `$!` is empty then, just as when the app leaves a block with `break`. A call
# that is dropped on that way would look like one that the app had enough of.
# So this notes the timeout for as long as it is on its way. From 0.4 on the gem
# raises an error, which everybody can see.
module OnTimeout
  HERE = '<internal:netbridge/on_timeout.rb>'

  class << self
    def patch(_)
      error = ::Timeout::Error if defined?(::Timeout::Error)
      return unless error.is_a?(::Class) && throws?(error)
      Patch.keep(error, :exception)
      Patch.keep(error.singleton_class, :catch)
      error.class_eval do
        # Ruby calls this in the thread that gets the error, and it is thrown from in here.
        def exception(*args)
          return _netbridge_exception(*args) unless thread.equal?(Thread.current)
          earlier, Thread.current[THROWN] = Thread.current[THROWN], self
          raised = _netbridge_exception(*args)
          # Nobody was left to catch it, so it is raised after all.
          Thread.current[THROWN] = earlier
          raised
        end
      end
      error.singleton_class.class_eval do
        # Returns the backtrace that was thrown, or what the block returns.
        def catch(*args)
          mine = nil
          result = _netbridge_catch(*args) do |error|
            # Ruby may throw a copy of it, which has this as well.
            mine = error.instance_variable_set(:@_netbridge_thrown, error)
            yield error
          end
          return result unless Thread.current[THROWN]
          rest = caller.size
          AGENT.quiet(result) { OnTimeout.caught(mine, result, rest) }
        ensure
          AGENT.quiet { OnTimeout.over(mine) } if Thread.current[THROWN]
        end
      end
    end

    # What `catch` returns for this one. If it was thrown, that is the backtrace. The app gets
    # it as it is without us, up to where it asked for the timeout: Timeout counts the `rest`
    # from there on, to leave out lines of its own.
    def caught(error, result, rest)
      return result unless on_its_way?(error) && result.is_a?(Array) && result.size > rest
      result[0...-rest].reject { |line| line.to_s.start_with?(HERE) } + result.last(rest)
    end

    # It is on its way no more, wherever it went.
    def over(error)
      Thread.current[THROWN] = nil if on_its_way?(error)
    end

    private

    # Whether this is the one that is thrown right now.
    def on_its_way?(error)
      thrown = Thread.current[THROWN]
      !thrown.nil? && !error.nil? && thrown.instance_variable_get(:@_netbridge_thrown).equal?(error)
    end

    # Whether it is one that throws, and as it was.
    def throws?(error)
      error.instance_methods(false).include?(:exception) && error.method_defined?(:thread) &&
        error.singleton_methods(false).include?(:catch) && !Patch.kept?(error, :exception)
    end
  end
end
