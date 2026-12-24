# frozen_string_literal: true

# httpclient. The connection is a socket of Ruby, or an object around one.
module OnHttpclient
  WATCHED = Watch.kind(%i[gets read readpartial], %i[<<])

  class << self
    def patch(_)
      return unless defined?(::HTTPClient::Session) && Patch.possible?(::HTTPClient::Session, :query, :connect, :close, :closed?)
      Patch.keep(::HTTPClient::Session, :query, :connect)
      patch_session(::HTTPClient::Session)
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
  end
end
