# frozen_string_literal: true

# httpclient. The connection is a socket of Ruby, or an object around one.
module OnHttpclient
  WATCHED = Watch.kind(%i[gets read readpartial], %i[<<])
  # The exchange that a thread is at.
  NOW = :netbridge_httpclient

  class << self
    def patch(_)
      return unless defined?(::HTTPClient::Session) && Patch.possible?(::HTTPClient::Session, :query, :connect, :close, :closed?)
      return unless Patch.possible?(::HTTPClient, :do_get_block, :do_get_stream)
      Patch.keep(::HTTPClient::Session, :query, :connect)
      Patch.keep(::HTTPClient, :do_get_block, :do_get_stream)
      patch_session(::HTTPClient::Session)
      patch_client(::HTTPClient)
    end

    def exchange_for(request)
      url = url_of(request.header)
      Exchange.new(request.header.request_method, url) unless Link.own?(url)
    end

    def follow(io, exchange)
      # An app can say what is to come in place of an answer.
      Watch.follow(io, OnHttpclient, exchange) unless defined?(::HTTPClient::LoopBackSocket) && io.is_a?(::HTTPClient::LoopBackSocket)
    end

    # Has the request fail the way it does when nobody listens there.
    def refuse(rule, site)
      error = Watch.refused(rule)
      raise error.class, "#{rule['fail']} (#{site.host}:#{site.port})"
    end

    def hold_back(_io, rule)
      Watch.hold_back(rule) # the client reads under a timeout
    end

    private

    def url_of(header)
      uri = header.request_uri
      port = ":#{uri.port}" unless uri.port.nil? || uri.port == (uri.scheme.casecmp?('https') ? 443 : 80)
      "#{uri.scheme.downcase}://#{uri.host}#{port}#{header.__send__(:create_query_uri)}"
    end

    def patch_session(session)
      session.class_eval do
        def query(request)
          exchange = AGENT.quiet { OnHttpclient.exchange_for(request) }
          return _netbridge_query(request) unless exchange
          Thread.current[NOW] = exchange
          exchange.during do
            begin
              close if exchange.diverted? && !closed?
              OnHttpclient.refuse(exchange.rule, @proxy || @dest) if exchange.refused?
              @_netbridge_exchange = exchange
              AGENT.quiet { OnHttpclient.follow(@socket, exchange) } unless closed?
              _netbridge_query(request)
            ensure
              @_netbridge_exchange = nil
            end
          end
        end

        private

        def connect
          exchange = @_netbridge_exchange if defined?(@_netbridge_exchange)
          return _netbridge_connect unless exchange
          socket = AGENT.quiet { Link.hand_over } if exchange.mocked?
          exchange.without_rule if exchange.mocked? && !socket
          if socket
            @socket = socket
            @socket.sync = @socket_sync
            @state = :WAIT
          else
            _netbridge_connect
          end
          AGENT.quiet { OnHttpclient.follow(@socket, exchange) }
        end
      end
    end

    def patch_client(client)
      client.class_eval do
        private

        def do_get_block(*args, &block)
          _netbridge_to_the_end { _netbridge_do_get_block(*args, &block) }
        end

        # In a thread of its own.
        def do_get_stream(*args)
          _netbridge_to_the_end { _netbridge_do_get_stream(*args) }
        end

        # A timeout can strike between two reads. The connection stays open then.
        def _netbridge_to_the_end
          # The app can send another request in a block that gets the pieces of a response.
          outer = Thread.current[NOW]
          done = false
          result = yield
          done = true
          result
        ensure
          Thread.current[NOW]&.failed(AGENT.reason) unless done || Thread.current[NOW].equal?(outer)
          Thread.current[NOW] = outer
        end
      end
    end
  end
end
