# frozen_string_literal: true

# What the app has others do for it, in threads and pools of them. They are told
# here for which request they work.
module Tasks
  class << self
    def patch(file)
      case file
      when '/concurrent/executor/ruby_executor_service.rb' then follow_pool(::Concurrent::RubyExecutorService)
      when '/concurrent/executor/serialized_execution.rb' then follow_pool(::Concurrent::SerializedExecution)
      end
    end

    # From Ruby 3.2 on a thread gets this from the one that starts it.
    def follow_threads
      one = ::Thread.singleton_class
      return if ::Fiber.respond_to?(:[]) || Patch.kept?(one, :new)
      %i[new start fork].each do |name|
        Patch.keep(one, name)
        one.class_eval(<<-RUBY, '<internal:netbridge/on_tasks.rb>', __LINE__ + 1)
          def #{name}(*args, &block)
            thread = _netbridge_#{name}(*args, &block)
            AGENT.quiet { Context.hand_to(thread) }
            thread
          end
          ruby2_keywords(:#{name})
        RUBY
      end
    end

    # A task that does the same, for the request of now. The threads of a pool outlive that, and work for others too.
    def carried(task)
      request = Context.current
      proc { |*args| Context.during(request) { task.call(*args) } }.ruby2_keywords
    end

    private

    def follow_pool(owner)
      return if Patch.kept?(owner, :post)
      Patch.keep(owner, :post)
      owner.class_eval do
        def post(*args, &task)
          task = AGENT.quiet(task) { Tasks.carried(task) } if task
          _netbridge_post(*args, &task)
        end
      end
    end
  end
end
