# frozen_string_literal: true

# Clients whose calls the agent can't tell about. The collector hears which of
# them the app uses, once it makes a call with one. Else its list would just stay
# empty.
module OnUnseen
  # What each is called, and the class with the method that all of its calls go through.
  CLIENTS = {
    '/lib/em-http.rb' => ['em-http-request', 'EventMachine::HttpConnection', :setup_request],
    '/lib/net-http2.rb' => ['net-http2', 'NetHttp2::Client', :ensure_open],
    '/lib/patron.rb' => ['Patron', 'Patron::Session', :build_request],
  }.freeze

  class << self
    def patch(ending)
      client, owner, method = CLIENTS[ending]
      return unless ::Object.const_defined?(owner)
      owner = ::Object.const_get(owner)
      return unless Patch.possible?(owner, method)
      hidden = owner.private_method_defined?(method)
      Patch.keep(owner, method)
      owner.class_eval(<<~RUBY, '<internal:netbridge/on_unseen.rb>', __LINE__ + 1)
        def #{method}(*args, &block)
          OnUnseen.tell(#{client.inspect})
          _netbridge_#{method}(*args, &block)
        end
        ruby2_keywords(#{method.inspect})
      RUBY
      owner.__send__(:private, method) if hidden
    end

    def tell(client)
      told = AGENT.state[:unseen] ||= {}
      return if told.key?(client)
      told[client] = true
      AGENT.quiet { Link.tell({ kind: 'unseen', client: client }) }
    end
  end
end
