# frozen_string_literal: true

# Requests that the app's own server receives. The app is called in the context
# of the request, so that the collector can tell which calls it made for it.
#
# Nearly all servers for Ruby call a Rack app, with one request at a time. That
# may be seen by the server, and then once more by the framework: the first one
# counts.
module Inbound
  # Headers that have a name of their own in there.
  OTHER_HEADERS = { 'CONTENT_TYPE' => 'content-type', 'CONTENT_LENGTH' => 'content-length' }.freeze
  CLOSED = 'closed before the response was complete'
  # A response with one of these has no body, nor does that to a HEAD request.
  # Whatever the app has returned for it, the server only closes that.
  NO_BODY = [204, 205, 304].freeze

  class << self
    # An app for a server to call, which calls that one.
    def app(app)
      App === app || !app.respond_to?(:call) ? app : App.new(app)
    end

    # Calls the block with a Rack request. It returns the response.
    def handle(env)
      request = AGENT.quiet { from_rack(env) }
      return yield unless request
      done = false
      response = Context.during(request) { yield }
      done = true
      AGENT.quiet(response) { answered(request, response, env['REQUEST_METHOD']) }
    ensure
      request.failed($! || CLOSED) if request && !done
    end

    # A request that is about to be handled. None if it is already.
    def receive(method, url, headers, port, http2 = false)
      return if handled?
      tell_port(port)
      Call.new(method, url, headers, source: 'inbound', http2: http2)
    end

    private

    def handled?
      request = Context.current
      request && !request.over
    end

    # The collector wants to know which ports the app listens on.
    def tell_port(port)
      key = [Process.pid, port]
      ports = AGENT.state[:ports]
      return if port.nil? || ports[key]
      ports[key] = true
      Link.tell({ kind: 'listen', pid: Process.pid, port: port.to_i })
    end

    def from_rack(env)
      headers = env.select { |name, value| name.start_with?('HTTP_') && value.is_a?(String) && !(name == 'HTTP_VERSION' && value.start_with?('HTTP/')) }
      headers = headers.map { |name, value| [name[5..-1].tr('_', '-').downcase, value] }
      headers += OTHER_HEADERS.map { |key, name| [name, env[key]] if env[key] }.compact
      port = env['SERVER_PORT'] unless env['rack.test'] # nobody listens there
      receive(env['REQUEST_METHOD'], url_of(env), headers, port, env['SERVER_PROTOCOL'].to_s.start_with?('HTTP/2'))
    end

    def url_of(env)
      # Most servers have the url as it came.
      path = env['REQUEST_URI'].to_s
      if path.empty?
        path = "#{env['SCRIPT_NAME']}#{env['PATH_INFO']}".b.gsub(/[^\x21-\x7e]/n) { |byte| format('%%%02X', byte.ord) }
        path += "?#{env['QUERY_STRING']}" unless env['QUERY_STRING'].to_s.empty?
      end
      return path if path.match?(%r{\Ahttps?://}i)
      host = env['HTTP_HOST'] || "#{env['SERVER_NAME']}:#{env['SERVER_PORT']}"
      "#{env['rack.url_scheme'] || 'http'}://#{host}#{path}"
    end

    # The same response, or one with a body that is looked after.
    def answered(request, response, method)
      status, headers, body = response
      if status.to_i < 100 # the app has taken over the connection
        request.ended
        return response
      end
      request.response(status.to_i, '', pairs(headers))
      later = later?(body)
      request.ended if !later || method == 'HEAD' || status.to_i < 200 || NO_BODY.include?(status.to_i)
      later ? [status, headers, Body.new(body, request)] : response
    end

    # A header with several values is a list since Rack 3, and had a line for each before that.
    def pairs(headers)
      headers.flat_map { |name, value| Array(value).grep(String).flat_map { |text| text.split("\n") }.map { |text| [name, text] } }
    end

    # Whether the app may make calls while the server reads the body. A server
    # treats lists and files in its own way, so these stay what they are.
    def later?(body)
      return false if body.is_a?(Array) || body.respond_to?(:to_path)
      return false if defined?(::Protocol::HTTP::Body::Readable) && body.is_a?(::Protocol::HTTP::Body::Readable)
      body.respond_to?(:each) || body.respond_to?(:call)
    end
  end

  class App < StandIn
    def call(env)
      Inbound.handle(env) { @object.call(env) }
    end
  end

  # What the app has returned for a body.
  class Body < StandIn
    # What gives the server all of it.
    ALL = %i[each call to_ary].freeze

    def initialize(object, request)
      super(object)
      @request = request
    end

    def method_missing(name, *args, &block)
      done = false
      result = Context.during(@request) { super }
      done = true
      @request.ended if ALL.include?(name) && (block || name != :each)
      @request.failed(CLOSED) if name == :close
      result
    ensure
      @request.failed($! || CLOSED) if !done && ALL.include?(name)
    end
    ruby2_keywords(:method_missing)
  end
end
