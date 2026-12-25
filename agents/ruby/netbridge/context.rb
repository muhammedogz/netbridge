# frozen_string_literal: true

# The request that the app is handling, wherever in it a call is made. It may be
# over: work that it has started can go on.
module Context
  # Whether new threads and fibers get what the one has that starts them. A gem
  # that comes with async adds `Fiber[]` to older versions, where threads don't.
  HANDED_ON = RUBY_VERSION.to_f >= 3.2

  class << self
    if HANDED_ON
      def current
        Fiber[:netbridge_request]
      end

      def current=(request)
        Fiber[:netbridge_request] = request
      end
    else
      # A thread gets it from the part for tasks, and a fiber sees that of its
      # thread. That has none if each fiber handles a request of its own.
      def current
        thread = Thread.current
        thread[:netbridge_request] || thread.thread_variable_get(:netbridge_request)
      end

      def current=(request)
        thread = Thread.current
        thread[:netbridge_request] = request
        thread.thread_variable_set(:netbridge_request, request) unless scheduled?
      end

      # A thread that is about to start.
      def hand_to(thread)
        thread.thread_variable_set(:netbridge_request, current) if current
      end

      private

      def scheduled?
        Fiber.respond_to?(:scheduler) && Fiber.scheduler
      end
    end

    public

    # What is done in the block is done for that request.
    def during(request)
      before = current
      self.current = request
      yield
    ensure
      self.current = before
    end
  end
end
