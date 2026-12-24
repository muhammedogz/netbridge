# frozen_string_literal: true

# The request that the app is handling, wherever in it a call is made. It may be
# over: work that it has started can go on.
module Context
  class << self
    if Fiber.respond_to?(:[])
      # New threads and fibers get what this one has.
      def current
        Fiber[:netbridge_request]
      end

      def current=(request)
        Fiber[:netbridge_request] = request
      end
    else
      # Up to Ruby 3.1 they don't. A thread gets it from the part for tasks, and
      # a fiber sees that of its thread, unless each fiber handles a request of its own.
      def current
        thread = Thread.current
        thread[:netbridge_request] || (thread.thread_variable_get(:netbridge_request) unless scheduled?)
      end

      def current=(request)
        thread = Thread.current
        thread[:netbridge_request] = request
        thread.thread_variable_set(:netbridge_request, request) unless scheduled?
      end

      # A thread that was just started.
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
