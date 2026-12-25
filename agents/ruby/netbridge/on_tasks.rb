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
      return if Context::HANDED_ON || Patch.kept?(::Thread, :initialize)
      Patch.keep(::Thread, :initialize)
      ::Thread.class_eval do
        # It is told before it starts. It may be at work before the one that starts it goes on.
        def initialize(*args, &block)
          AGENT.quiet { Context.hand_to(self) }
          _netbridge_initialize(*args, &block)
        end
        ruby2_keywords(:initialize)
        private :initialize
      end
      follow_started(::Thread.singleton_class)
    end

    # A task that does the same, for the request of now. The threads of a pool outlive that, and work for others too.
    def carried(task)
      request = Context.current
      proc { |*args| Context.during(request) { task.call(*args) } }.ruby2_keywords
    end

    private

    # These two leave out `initialize`. Without one of its own in a class, `new` does the same.
    def follow_started(one)
      Patch.keep(one, :new)
      %i[start fork].each do |name|
        Patch.keep(one, name)
        one.class_eval(<<-RUBY, '<internal:netbridge/on_tasks.rb>', __LINE__ + 1)
          def #{name}(*args, &block)
            return _netbridge_new(*args, &block) if block && instance_method(:initialize).owner.equal?(::Thread)
            thread = _netbridge_#{name}(*args, &block)
            AGENT.quiet { Context.hand_to(thread) }
            thread
          end
          ruby2_keywords(:#{name})
        RUBY
      end
    end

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
