# frozen_string_literal: true

# http.rb, the gem that is called `http`. What it calls the timeout of a
# connection is the object that reads, writes and waits.
module OnHttpRb
  WATCHED = Watch.kind(%i[readpartial], %i[write <<])

  class << self
    def patch(_)
      return unless defined?(::HTTP::Connection) && defined?(::HTTP::Timeout::Null) && defined?(::HTTP::Request)
      return unless Patch.possible?(::HTTP::Connection, :initialize, :send_request, :read_headers!, :readpartial, :failed_proxy_connect?)
      return unless Patch.possible?(::HTTP::Timeout::Null, :readpartial, :write, :<<, :close)
      return unless defined?(::HTTP::Client) && Patch.possible?(::HTTP::Client, :perform)
      Patch.keep(::HTTP::Connection, :initialize, :send_request, :read_headers!, :readpartial)
      Patch.keep(::HTTP::Client, :perform)
      patch_connection(::HTTP::Connection)
      patch_client(::HTTP::Client)
    end

    def exchange_for(request)
      url = url_of(request)
      Exchange.new(request.verb, url) unless Link.own?(url)
    end

    # What gets a connection to the collector, in place of the request to the backend.
    def to_collector
      ::HTTP::Request.new(verb: :get, uri: "http://127.0.0.1:#{Link::PORT}/")
    end

    # Has the request fail the way it does when nobody listens there.
    def refuse(rule)
      raise Watch.refused(rule)
    rescue SystemCallError => error
      raise ::HTTP::ConnectionError, "failed to connect: #{error}"
    end

    def hold_back(io, rule)
      left = variable(io, :@time_left) # until all of the request has to be over
      io.instance_variable_set(:@time_left, left - Mocks.delay(rule)) if left
      limit = [left, variable(io, :@read_timeout)].compact.min
      Watch.hold_back(rule, limit) or raise ::HTTP::TimeoutError, "Read timed out after #{limit} seconds"
    end

    def variable(object, name)
      object.instance_variable_get(name) if object.instance_variable_defined?(name)
    end

    private

    def url_of(request)
      target = request.headline.split(' ')[1]
      return target if target.match?(%r{\Ahttps?://}i) # a proxy wants all of it
      uri = request.uri
      host = uri.host
      host = "[#{host}]" if host.include?(':') && !host.start_with?('[')
      port = ":#{uri.port}" unless uri.port.nil? || uri.port == (uri.scheme == 'https' ? 443 : 80)
      "#{uri.scheme}://#{host}#{port}#{target}"
    end

    def patch_client(client)
      client.class_eval do
        def perform(*args)
          done = false
          response = _netbridge_perform(*args)
          done = true
          response
        ensure
          # A timeout can strike in between, and the connection stays open then.
          @connection&.instance_variable_get(:@_netbridge_exchange)&.failed(AGENT.reason) unless done
        end
      end
    end

    def patch_connection(connection)
      connection.class_eval do
        # The first request comes with the connection, and is sent right after.
        def initialize(request, options)
          @_netbridge_options = options
          @_netbridge_exchange = nil
          exchange = AGENT.quiet { OnHttpRb.exchange_for(request) }
          return _netbridge_initialize(request, options) unless exchange
          exchange.during do
            OnHttpRb.refuse(exchange.rule) if exchange.refused?
            begin
              _netbridge_initialize(exchange.mocked? ? OnHttpRb.to_collector : request, options)
            rescue ::HTTP::Error
              raise unless exchange.mocked?
              exchange.without_rule
              retry
            end
            exchange.failed("the proxy answered with #{status_code}") if failed_proxy_connect?
          end
          @_netbridge_exchange = @_netbridge_first = exchange
        end

        def send_request(request)
          first = @_netbridge_first if defined?(@_netbridge_first)
          @_netbridge_first = nil
          exchange = @_netbridge_exchange = first || AGENT.quiet { OnHttpRb.exchange_for(request) }
          return _netbridge_send_request(request) unless exchange
          exchange.during do
            OnHttpRb.refuse(exchange.rule) if exchange.refused?
            _netbridge_to_collector(exchange) if exchange.mocked? && !first
            AGENT.quiet { Watch.follow(@socket, OnHttpRb, exchange) }
            _netbridge_send_request(request)
          end
        end

        def read_headers!
          return _netbridge_read_headers! unless @_netbridge_exchange
          @_netbridge_exchange.during { _netbridge_read_headers! }
        end

        # Of the body.
        def readpartial(*args)
          return _netbridge_readpartial(*args) unless @_netbridge_exchange
          @_netbridge_exchange.during { _netbridge_readpartial(*args) }
        end

        private

        # This connection has been used before. From now on it is one to the collector.
        def _netbridge_to_collector(exchange)
          flush if respond_to?(:flush) # there may be more of the last response
          return if @pending_response || @pending_request # which http.rb is about to complain of
          # Not under AGENT.quiet, which would hold up the timeout that http.rb has for this.
          collector = self.class.new(OnHttpRb.to_collector, @_netbridge_options)
          @socket.close unless @socket.closed?
          @socket = collector.instance_variable_get(:@socket)
        rescue ::HTTP::Error
          exchange.without_rule
        end
      end
    end
  end
end
