# frozen_string_literal: true

# Where servers and frameworks call the app. Servers do so for any app, but not
# all of them are written in Ruby. The frameworks make up for that.
module Servers
  class << self
    def patch(file)
      Tasks.follow_threads
      case file
      when '/puma/server.rb' then wrap_app(::Puma::Server, :initialize)
      when '/rack/handler/puma.rb' then rackup_puma((defined?(::Rackup::Handler::Puma) ? ::Rackup::Handler::Puma : ::Rack::Handler::Puma).singleton_class)
      when '/unicorn/http_server.rb' then wrap_built_app(::Unicorn::HttpServer)
      when '/pitchfork/http_server.rb' then wrap_built_app(::Pitchfork::HttpServer)
      when '/protocol/rack/adapter/generic.rb' then wrap_app(::Protocol::Rack::Adapter::Generic, :initialize)
      when '/thin/connection.rb' then wrap_app(::Thin::Connection, :app=)
      when '/webrick/httpserver.rb' then webrick(::WEBrick::HTTPServer)
      when '/rackup/handler/webrick.rb' then webrick(::Rackup::Handler::WEBrick)
      when '/rails/engine.rb' then framework(::Rails::Engine)
      when '/sinatra/base.rb' then framework(::Sinatra::Base.singleton_class)
      end
    end

    private

    # The app comes with the first argument of that method.
    def wrap_app(owner, name)
      return if Patch.kept?(owner, name)
      Patch.keep(owner, name)
      owner.class_eval(<<-RUBY, '<internal:netbridge/on_servers.rb>', __LINE__ + 1)
        def #{name}(app, *rest, &block)
          __send__(:"_netbridge_#{name}", AGENT.quiet(app) { Inbound.app(app) }, *rest, &block)
        end
        ruby2_keywords(:"#{name}")
      RUBY
      owner.__send__(:private, name) if name == :initialize
    end

    # What `rackup` starts Puma with. This method loads the server, since Puma 6
    # with require_relative, which nobody else sees. So the server is patched here.
    def rackup_puma(owner)
      return if Patch.kept?(owner, :config)
      Patch.keep(owner, :config)
      owner.class_eval do
        def config(*args)
          result = _netbridge_config(*args)
          AGENT.look
          result
        end
        ruby2_keywords(:config)
      end
    end

    # The app can be a block that makes one.
    def wrap_built_app(owner)
      return if Patch.kept?(owner, :build_app!)
      Patch.keep(owner, :build_app!)
      owner.class_eval do
        def build_app!
          result = _netbridge_build_app!
          AGENT.quiet { self.app = Inbound.app(app) }
          result
        end
      end
    end

    def framework(owner)
      return if Patch.kept?(owner, :call)
      Patch.keep(owner, :call)
      owner.class_eval do
        def call(env)
          Inbound.handle(env) { _netbridge_call(env) }
        end
      end
    end

    # It has its own way to say what a request and a response are, and calls Rack
    # apps too. The server that Rackup makes for these leaves out its own method.
    def webrick(owner)
      return if Patch.kept?(owner, :service)
      Patch.keep(owner, :service)
      owner.class_eval do
        def service(req, res)
          request = AGENT.quiet { Servers.webrick_request(req) }
          return _netbridge_service(req, res) unless request
          done = false
          result = Context.during(request) { _netbridge_service(req, res) }
          done = true
          result
        ensure
          AGENT.quiet { Servers.webrick_response(request, res, done ? nil : $!) } if request
        end
      end
    end

    public

    def webrick_request(req)
      headers = req.enum_for(:each).to_a
      Inbound.receive(req.request_method, req.request_uri.to_s, headers, req.port)
    end

    # Errors with a status are the way to answer with that one.
    def webrick_response(request, res, error)
      status = error.is_a?(::WEBrick::HTTPStatus::Status) ? error.code : 500 if error
      headers = res.enum_for(:each).to_a + res.cookies.map { |cookie| ['set-cookie', cookie.to_s] }
      request.response(status || res.status, '', headers)
      # It calls that when it has sent the headers.
      if !error && res.body.respond_to?(:call) && res.request_method != 'HEAD' then res.body = Inbound::Body.new(res.body, request)
      else request.ended
      end
    end
  end
end
