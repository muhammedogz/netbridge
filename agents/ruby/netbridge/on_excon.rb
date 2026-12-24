# frozen_string_literal: true

# Excon, which the clients for Docker and fog are built on. It has an object for
# each connection that reads, writes and waits.
module OnExcon
  WATCHED = Watch.kind(%i[read readline], %i[write])
  # Where the exchange is until its request has a connection. Several threads can use one Excon::Connection.
  NEXT = :netbridge_excon

  class << self
    def patch(_)
      return unless defined?(::Excon::Connection) && defined?(::Excon::Socket)
      return unless Patch.possible?(::Excon::Connection, :request, :requests, :request_call, :socket, :sockets, :reset)
      return unless Patch.possible?(::Excon::Socket, :read, :readline, :write, :data)
      Patch.keep(::Excon::Connection, :request, :requests, :request_call, :socket)
      patch_connection(::Excon::Connection)
    end

    def exchange_for(datum)
      return if datum.key?(:response) # that is one of the app's own, see Excon.stub
      url = url_of(datum)
      Exchange.new(datum[:method], url) unless Link.own?(url)
    end

    # A connection to the collector, in place of the one to the backend. As Excon
    # makes it, this may take a timeout of the app, which AGENT.quiet would hold up.
    def to_collector(datum)
      ::Excon::Socket.new(datum.merge(
        hostname: '127.0.0.1', port: Link::PORT, family: ::Socket::AF_INET, proxy: nil, connect_timeout: Link::PATIENCE
      ))
    rescue ::Excon::Error, SystemCallError
      nil
    end

    def hold_back(io, rule)
      what = 'read'
      limit = io.data[:read_timeout]
      left = io.data[:deadline] && io.data[:deadline] - AGENT.now
      what, limit = 'request', [0, left].max if left && (limit.nil? || left < limit)
      Watch.hold_back(rule, limit) or raise ::Excon::Error::Timeout, "#{what} timeout reached"
    end

    private

    def url_of(datum)
      path = "#{datum[:path]}#{::Excon::Utils.query_string(datum)}"
      return "http://unix:#{datum[:socket]}:#{path}" if datum[:scheme] == 'unix'
      port = ":#{datum[:port]}" unless datum[:port].to_i == (datum[:scheme] == 'https' ? 443 : 80)
      "#{datum[:scheme]}://#{datum[:host]}#{port}#{path}"
    end

    def patch_connection(connection)
      connection.class_eval do
        def request(*args, &block)
          _netbridge_to_the_end { _netbridge_request(*args, &block) }
        end

        # One after the other, before the first response.
        def requests(*args)
          _netbridge_to_the_end { _netbridge_requests(*args) }
        end

        def request_call(datum)
          exchange = AGENT.quiet { OnExcon.exchange_for(datum) }
          return _netbridge_request_call(datum) unless exchange
          exchange.during do
            begin
              Thread.current[NEXT] = exchange
              _netbridge_request_call(datum)
            ensure
              Thread.current[NEXT] = nil
            end
          end
        end

        def socket(*args)
          exchange = Thread.current[NEXT]
          return _netbridge_socket(*args) unless exchange
          Thread.current[NEXT] = nil
          raise Watch.refused(exchange.rule) if exchange.refused?
          if exchange.mocked?
            collector = OnExcon.to_collector(args[0] || @data)
            reset if collector
            collector ? sockets[@socket_key] = collector : exchange.without_rule
          end
          socket = _netbridge_socket(*args)
          AGENT.quiet { Watch.follow(socket, OnExcon, exchange) }
          socket
        end
        private :socket

        private

        def _netbridge_to_the_end
          done = false
          result = yield
          done = true
          result
        ensure
          AGENT.quiet { sockets[@socket_key]&.then { |socket| Watch.give_up(socket) } } unless done
        end
      end
    end
  end
end
