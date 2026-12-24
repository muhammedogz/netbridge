# frozen_string_literal: true

# Net::HTTP, and all that is built on it: open-uri, Faraday, HTTParty,
# rest-client, the AWS SDK, …
#
# What goes over the connection is looked at right there, in the object that
# Net::HTTP reads from and writes to.
module NetHttp
  # What is patched. All versions from Ruby 2.7 on have these.
  METHODS = { HTTP: %i[start do_start begin_transport], BufferedIO: %i[write0 rbuf_fill close] }.freeze
  # `Net::HTTP.get_response` and the like, and what is behind `URI.open`.
  SHORTCUTS = { get: 'GET', get_response: 'GET', get_print: 'GET', post: 'POST', post_form: 'POST', put: 'PUT', open_http: 'GET' }.freeze
  # Seconds between the connection and the first request on it, if the app wanted both at once.
  AT_ONCE = 0.1

  # Up to Ruby 3.0 a body that is read from a stream goes right to the socket.
  # With this in place of the Net::BufferedIO it goes through that, as it does later.
  class Through < StandIn
    def io
      self
    end

    def to_io
      @object.io.to_io
    end
  end

  # Stands for a connection that waits for the first request, see put_off?. If
  # the app wants to do anything else with it, that is when it gets connected.
  class PutOff < StandIn
    # So Net::HTTP connects once it has a request.
    def closed?
      true
    end

    def close; end

    # net-http-persistent sets TCP_NODELAY, which Net::HTTP does by itself.
    def setsockopt(*)
      0
    end

    def respond_to_missing?(name, _all = false)
      (@object.use_ssl? ? ::OpenSSL::SSL::SSLSocket : ::TCPSocket).method_defined?(name)
    end

    def method_missing(name, *args, &block)
      @object.__send__(:connect)
      @object.instance_variable_get(:@socket).io.public_send(name, *args, &block)
    end
    ruby2_keywords(:method_missing)
  end

  class << self
    def patch(_)
      # RubyGems has a copy for itself.
      [(::Net if defined?(::Net)), (::Gem::Net if defined?(::Gem::Net))].compact.each do |net|
        next unless METHODS.keys.all? { |name| net.const_defined?(name, false) }
        next unless METHODS.all? { |name, methods| methods.all? { |method| patchable?(net.const_get(name), method) } }
        METHODS.each do |name, methods|
          Patch.keep(net.const_get(name), *methods)
          # WebMock has `Net::HTTP` stand for another class. This is where to find the rest of theirs.
          net.const_get(name).class_eval("private def _netbridge_net() ::#{net} end", __FILE__, __LINE__)
        end
        patch_http(net::HTTP)
        patch_io(net::BufferedIO)
        patch_request(net::HTTPGenericRequest) if RUBY_VERSION < '3.1'
      end
      prepare(::TCPSocket) if RUBY_VERSION >= '4.0'
    end

    # The exchange for a request that is about to be made. None for one that is not to be told.
    def exchange_for(http, request)
      url = url_of(http, request.path)
      return if Link.own?(url)
      began, ended = variable(http, :@_netbridge_connected)
      http.instance_variable_set(:@_netbridge_connected, nil)
      exchange = Exchange.new(request.method, url, ended && AGENT.now - ended < AT_ONCE ? began : nil)
      exchange.without_rule if exchange.mocked? && !to_collector?(http)
      # It has to connect once more. That can take long, or fail.
      exchange.started(request.to_hash) if exchange.refused? || socket_of(http)&.closed?
      exchange
    end

    # Has the request fail, as a rule wants it to.
    def refuse(http, rule)
      socket_of(http)&.close
      sleep(Mocks.delay(rule))
      # Net::HTTP puts it that way when nobody listens there.
      error = Errno::ECONNREFUSED.new(rule['fail'])
      raise error, "Failed to open TCP connection to #{http.address}:#{http.port} (#{error.message})"
    end

    # Has an exchange see what goes over the connection.
    def follow(io, exchange)
      io.instance_variable_set(:@_netbridge, exchange)
      # A server may have sent more than the last response was to have. Net::HTTP takes that for the start of the next one.
      rest = variable(io, :@rbuf).to_s
      rest = rest.byteslice(variable(io, :@rbuf_offset).to_i, rest.bytesize)
      exchange.go_on if !rest.empty? && exchange.received(rest) == :too_early
    end

    # Whether the connection can wait for the request. It has to if a rule may
    # answer that one, as the backend need not be there.
    def put_off?(http)
      origin = url_of(http, '')
      return false if Link.own?("#{origin}/") || !Mocks.expected?(origin)
      use(http, PutOff.new(http))
      true
    end

    # There was no connection for the block, or for what the app wanted to do next.
    def not_connected(http, block, began, error)
      method, url = wanted(http, block) || ['CONNECT', url_of(http, '/')]
      Call.new(method.to_s.upcase, url, [], began: began).failed(error || Exchange::TIMEOUT) unless Link.own?(url)
    end

    # A rule wants the answer to come later than it did.
    def hold_back(io, rule)
      delay = Mocks.delay(rule)
      limit = io.read_timeout
      sleep(limit ? [delay, limit].min : delay)
      raise net_of(io)::ReadTimeout.new(io.io) if limit && delay > limit
    end

    # Up to Ruby 2.7 there is a warning if one doesn't exist.
    def variable(object, name)
      object.instance_variable_get(name) if object.instance_variable_defined?(name)
    end

    private

    # With its first call `TCPSocket.new` puts down the names of its options, one
    # by one. A Ractor that calls it at the same time fails, as it knows only some
    # of them. That is rare, but not once all have waited for our first list of
    # rules. So the first call is this one. It ends before there is a connection.
    def prepare(socket)
      init = socket.instance_method(:initialize)
      init.bind_call(socket.allocate, nil, nil, netbridge: nil) unless init.source_location
    rescue ArgumentError
      nil
    end

    def patchable?(owner, method)
      (owner.method_defined?(method) || owner.private_method_defined?(method)) && !Patch.kept?(owner, method)
    end

    # Whether the request can go to the collector in place of the backend, which it then does.
    def to_collector?(http)
      socket = Link.dial or return false
      socket.autoclose = false # that is up to the other one
      socket_of(http)&.close
      use(http, ::TCPSocket.for_fd(socket.fileno))
      # Or it would be taken for one that has waited for the next request.
      http.instance_variable_set(:@last_communicated, nil)
      true
    end

    def net_of(object)
      object.__send__(:_netbridge_net)
    end

    def socket_of(http)
      http.instance_variable_get(:@socket)
    end

    def use(http, socket)
      settings = %i[read_timeout write_timeout continue_timeout].map { |name| [name, http.__send__(name)] }.to_h
      io = net_of(http)::BufferedIO.new(socket, **settings, debug_output: http.instance_variable_get(:@debug_output))
      http.instance_variable_set(:@socket, io)
    end

    def url_of(http, path)
      return path if path.match?(%r{\Ahttps?://}i) # to a proxy that the app looks after itself
      io = socket_of(http)&.io
      # The connection goes through a file, like that of Docker.
      return "http://unix:#{io.remote_address.unix_path}:#{path}" if defined?(::UNIXSocket) && io.is_a?(::UNIXSocket) && !io.closed?
      host = http.address
      host = "[#{host}]" if host.include?(':') && !host.start_with?('[')
      scheme, default = http.use_ssl? ? ['https', 443] : ['http', 80]
      "#{scheme}://#{host}#{":#{http.port}" unless http.port == default}#{path}"
    end

    # The request that a block would have made, from the variables that it can see.
    def wanted(http, block)
      return unless block
      scope = block.binding
      values = scope.local_variables.map { |name| scope.local_variable_get(name) }
      requests = values.grep(net_of(http)::HTTPGenericRequest)
      return [requests[0].method, url_of(http, requests[0].path)] if requests.size == 1
      if defined?(::Faraday::Env) && (env = values.grep(::Faraday::Env).first)
        return [env[:method], env[:url].to_s]
      end
      urls = values.grep(::URI::HTTP).select { |url| [url.hostname, url.port] == [http.address, http.port] }.uniq
      method = SHORTCUTS[scope.eval('__method__')] if [net_of(http)::HTTP, (::OpenURI if defined?(::OpenURI))].include?(scope.receiver)
      [method || 'CONNECT', url_of(http, urls[0].request_uri)] if urls.size == 1
    rescue ArgumentError # `&:request` has none
      nil
    end

    # -----------------------------------------------------------------------
    # The methods that take the place of theirs
    # -----------------------------------------------------------------------

    def patch_http(http)
      http.class_eval do
        def start(&block)
          @_netbridge_block = block
          _netbridge_start(&block)
        end

        def do_start
          block = NetHttp.variable(self, :@_netbridge_block)
          @_netbridge_block = nil
          return @started = true if AGENT.quiet { NetHttp.put_off?(self) }
          began = AGENT.now
          connected = false
          result = _netbridge_do_start
          connected = true
          @_netbridge_connected = [began, AGENT.now]
          result
        ensure
          AGENT.quiet { NetHttp.not_connected(self, block, began, AGENT.reason) } if began && !connected
        end
        private :do_start

        def begin_transport(request)
          exchange = AGENT.quiet { NetHttp.exchange_for(self, request) }
          return _netbridge_begin_transport(request) unless exchange
          ready = false
          NetHttp.refuse(self, exchange.rule) if exchange.refused?
          result = _netbridge_begin_transport(request)
          ready = true
          AGENT.quiet { NetHttp.follow(@socket, exchange) }
          result
        ensure
          exchange.failed(AGENT.reason) if exchange && !ready
        end
        private :begin_transport
      end
    end

    def patch_request(request)
      return unless patchable?(request, :send_request_with_body_stream)
      Patch.keep(request, :send_request_with_body_stream)
      request.class_eval do
        def send_request_with_body_stream(sock, ver, path, stream)
          sock = Through.new(sock) if NetHttp.variable(sock, :@_netbridge)
          _netbridge_send_request_with_body_stream(sock, ver, path, stream)
        end
        private :send_request_with_body_stream
      end
    end

    def patch_io(io)
      io.class_eval do
        def write0(*parts)
          exchange = @_netbridge if defined?(@_netbridge)
          return _netbridge_write0(*parts) if exchange.nil? || exchange.over?
          parts = parts.map { |part| exchange.sent(part) || part }
          written = false
          result = _netbridge_write0(*parts)
          written = true
          result
        ensure
          if exchange && !written
            $!.is_a?(Errno::EPIPE) ? exchange.interrupted($!) : exchange.failed(AGENT.reason)
          end
        end
        private :write0

        def rbuf_fill
          exchange = @_netbridge if defined?(@_netbridge)
          return _netbridge_rbuf_fill if exchange.nil? || exchange.over?
          size = @rbuf.bytesize
          filled = false
          result = _netbridge_rbuf_fill
          filled = true
          if exchange.received(@rbuf.byteslice(size, @rbuf.bytesize)) == :too_early
            filled = false
            NetHttp.hold_back(self, exchange.rule)
            filled = true
            exchange.go_on
          end
          result
        ensure
          if exchange && !filled
            $!.is_a?(EOFError) ? exchange.cut_off($!) : exchange.failed(AGENT.reason)
          end
        end
        private :rbuf_fill

        def close
          exchange = @_netbridge if defined?(@_netbridge)
          error = $!
          _netbridge_close
        ensure
          exchange.dropped(error) if exchange && !exchange.over?
        end
      end
    end
  end
end
