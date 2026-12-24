# frozen_string_literal: true

# httpx, over HTTP/1 and HTTP/2. A session sends any number of request objects at
# the same time. Each goes from one state to the next, and gets a response object.
module OnHttpx
  # The attempt whose request is about to get a connection, and those that the
  # session waits for. Each fiber has its own.
  NEXT = :netbridge_httpx
  OPEN = :netbridge_httpx_open

  # One that belongs to a request, and knows when that has gone out.
  class Attempt < AGENT::Attempt
    attr_reader :http2

    def initialize(request, url)
      super(request.verb, url)
      @request = request
      @sent = false
      @http2 = false
      # For a body in chunks, which has their sizes in it.
      @chunks = nil
    end

    # `headers`: those of the request and what the connection adds.
    quietly def sent(headers, http2)
      @sent = true
      @http2 = http2
      @chunks = Wire::Dechunker.new if !http2 && Wire.chunked?(headers)
      started(headers, http2 ? { http2: true } : {})
    end

    quietly def request_part(data)
      request_body(@chunks ? @chunks.feed(data.b) : data)
    end

    # Before 1.7 httpx waits forever if a request that it sends once more fails
    # at once. The plugins that do so count how many times are left.
    quietly def last_time
      @request.retries = 0 if @request.respond_to?(:retries=) && !@request.respond_to?(:on_response_arrived=)
    end

    # The request goes back to its first state, to be sent once more. Returns whether this one is over with that.
    quietly def left?
      dropped(nil) if @sent
      over?
    end
  end

  class << self
    def patch(_)
      return unless defined?(::HTTPX::Session) && defined?(::HTTPX::Request) && defined?(::HTTPX::Response) && defined?(::HTTPX::ErrorResponse)
      # Before 1.4 that took the request, which is not to be sent anywhere else.
      return unless ::HTTPX::Session.instance_method(:find_connection).parameters[0][1] == :request_uri
      http1, http2 = ::HTTPX::Connection::HTTP1, ::HTTPX::Connection::HTTP2
      parts = {
        ::HTTPX::Session => %i[send_requests send_request find_connection],
        ::HTTPX::Request => %i[transition response= drain_body],
        ::HTTPX::Response => %i[<< finish!],
        http1 => %i[set_protocol_headers join_headers],
        http2 => %i[set_protocol_headers],
      }
      return unless parts.all? { |owner, names| Patch.possible?(owner, *names) }
      parts.each { |owner, names| Patch.keep(owner, *names) }
      patch_session(::HTTPX::Session)
      patch_request(::HTTPX::Request)
      patch_response(::HTTPX::Response)
      patch_http1(http1)
      patch_http2(http2)
    end

    # Of a request that is about to be sent.
    def begin(request)
      return if request.verb == 'CONNECT' # to a proxy
      url = url_of(request)
      attempt = Attempt.new(request, url) unless Link.own?(url)
      request.instance_variable_set(:@_netbridge_attempt, attempt)
      (Thread.current[OPEN] ||= []).reject!(&:over?)
      Thread.current[OPEN] << attempt if attempt
      attempt
    end

    def attempt_of(request)
      request.instance_variable_get(:@_netbridge_attempt) if request.instance_variable_defined?(:@_netbridge_attempt)
    end

    # `added`: headers that the connection has for it.
    def sent(request, added)
      attempt_of(request)&.sent(request.headers.to_a + added.to_a, added.nil?)
    end

    def answered(attempt, response)
      if response.is_a?(::HTTPX::ErrorResponse) then attempt.failed(aborted?(response.error) ? AGENT.reason : response.error)
      elsif response.instance_variable_get(:@request)&.verb == 'CONNECT' then attempt.failed("the proxy answered with #{response.status}")
      elsif response.status >= 200 then attempt.answered(response.status, nil, response.headers.to_a)
      end
    end

    # What a session needs to reach the collector in place of the backend. Nil if it is gone.
    def to_collector(options)
      socket = Link.hand_over or return
      others = %i[transport addresses proxy].select { |name| options.respond_to?(name) }.map { |name| [name, nil] }.to_h
      [URI("http://127.0.0.1:#{Link::PORT}"), options.merge(io: socket, fallback_protocol: 'http/1.1', **others)]
    end

    # Waits as long as a rule wants to. Returns what the request gets then. The
    # other requests of the session wait as well.
    def hold_back(request, rule, response)
      limit = [request.read_timeout, request.request_timeout].compact.min
      return response if Watch.hold_back(rule, limit)
      error = ::HTTPX::ReadTimeoutError.new(request, nil, limit)
      # This ends the connection, which may have others over HTTP/2.
      raise error unless attempt_of(request).http2
      ::HTTPX::ErrorResponse.new(request, error)
    end

    private

    # Whether httpx only says that it has given up. What the app gets is the reason for that.
    def aborted?(error)
      defined?(::HTTPX::RequestAbortedError) && error.is_a?(::HTTPX::RequestAbortedError)
    end

    def url_of(request)
      return "http://unix:#{request.options.addresses&.first}:#{request.path}" if request.options.transport == 'unix'
      "#{request.origin}#{request.path}"
    end

    def patch_session(session)
      session.class_eval do
        # The plugins have methods of the same names, which call these.
        def find_connection(uri, selector, options)
          attempt, Thread.current[NEXT] = Thread.current[NEXT], nil
          if attempt&.refused?
            attempt.last_time
            raise ::HTTPX::ConnectionError, Watch.refused(attempt.rule).message
          elsif attempt&.mocked?
            collector = AGENT.quiet { OnHttpx.to_collector(options) }
            collector ? (uri, options = collector) : attempt.without_rule
          end
          _netbridge_find_connection(uri, selector, options)
        end

        private

        def send_request(request, *args, &block)
          Thread.current[NEXT] = AGENT.quiet { OnHttpx.begin(request) }
          _netbridge_send_request(request, *args, &block)
        ensure
          Thread.current[NEXT] = nil
        end

        # Returns when all of them have a response.
        def send_requests(*requests)
          # The app can use another session in a block that gets the pieces of a response.
          outer, open = Thread.current[OPEN], []
          done = false
          begin
            Thread.current[OPEN] = open
            responses = _netbridge_send_requests(*requests)
            done = true
            responses
          ensure
            open.each { |attempt| attempt.failed(AGENT.reason) } unless done
            Thread.current[OPEN] = outer
          end
        end
      end
    end

    def patch_request(request)
      request.class_eval do
        def transition(state)
          AGENT.quiet { OnHttpx.begin(self) if OnHttpx.attempt_of(self)&.left? } if state == :idle
          _netbridge_transition(state)
        end

        def response=(response)
          attempt = AGENT.quiet { OnHttpx.attempt_of(self) } if response
          if attempt
            response = OnHttpx.hold_back(self, attempt.rule, response) if response.is_a?(::HTTPX::Response) && attempt.hold_back?
            AGENT.quiet { OnHttpx.answered(attempt, response) }
          end
          __send__(:_netbridge_response=, response)
        end

        def drain_body
          data = _netbridge_drain_body
          AGENT.quiet { OnHttpx.attempt_of(self)&.request_part(data) } if data
          data
        end
      end
    end

    def patch_response(response)
      response.class_eval do
        # With the stream plugin the app gets it in here.
        def <<(data)
          attempt = AGENT.quiet { OnHttpx.attempt_of(@request) }
          attempt&.response_body(data)
          done = false
          result = __send__(:'_netbridge_<<', data)
          done = true
          result
        ensure
          attempt&.dropped($!) unless done
        end

        def finish!
          AGENT.quiet { OnHttpx.attempt_of(@request)&.finished }
          _netbridge_finish!
        end
      end
    end

    def patch_http1(parser)
      parser.class_eval do
        private

        def set_protocol_headers(request)
          added = _netbridge_set_protocol_headers(request)
          AGENT.quiet { OnHttpx.sent(request, added) }
          added
        end

        def join_headers(request)
          rule = AGENT.quiet { OnHttpx.attempt_of(request)&.then { |attempt| attempt.rule if attempt.mocked? } }
          return _netbridge_join_headers(request) unless rule
          added = set_protocol_headers(request)
          head = AGENT.quiet { Mocks.head(rule, request.verb, request.headers.to_a + added.to_a) }
          head ? @buffer << head : _netbridge_join_headers(request)
        end
      end
    end

    def patch_http2(parser)
      parser.class_eval do
        private

        def set_protocol_headers(request)
          AGENT.quiet { OnHttpx.sent(request, nil) }
          _netbridge_set_protocol_headers(request)
        end
      end
    end
  end
end
