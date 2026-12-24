# frozen_string_literal: true

# async-http, over HTTP/1 and HTTP/2. Its client sends a request object over a
# connection, and has an object for the response whose body the app reads.
module OnAsyncHttp
  # The attempt that a client is at. Each fiber has its own.
  NEXT = :netbridge_async_http

  # What bodies are extended with. An app takes one piece after the other. Some
  # bodies can also give it all at once with `join`, or as a body in memory.
  RESPONSE = Module.new do
    def read
      @_netbridge_attempt.reads(self) { super }
    end

    def join
      @_netbridge_attempt.reads(self, true) { super }
    end

    def finish
      @_netbridge_attempt.reads(self, true) { super }
    end

    def close(error = nil)
      super
    ensure
      @_netbridge_attempt.dropped(error || $!)
    end
  end

  REQUEST = Module.new do
    def read
      data = super
      @_netbridge_attempt.request_body(data) if data
      data
    end
  end

  # One that reads its response from such a body.
  class Attempt < AGENT::Attempt
    # `all`: whether the block returns all that is left.
    def reads(body, all = false)
      data = during { yield }
      return data if over?
      OnAsyncHttp.or_close(body) do
        AGENT.quiet do
          # With some versions a body in memory can be read only once.
          response_body(data.is_a?(String) ? data : data.instance_variable_get(:@chunks).join) if data
          finished if all || data.nil? || body.empty?
        end
      end
      data
    end
  end

  class << self
    def patch(_)
      return unless defined?(::Async::HTTP::Client) && Patch.possible?(::Async::HTTP::Client, :call, :make_response)
      Patch.keep(::Async::HTTP::Client, :call, :make_response)
      patch_client(::Async::HTTP::Client)
    end

    # `client` has what the request doesn't say.
    def attempt_for(client, request)
      return if request.connect? # to a proxy
      url = "#{request.scheme || client.scheme}://#{request.authority || client.authority}#{request.path}"
      Attempt.new(request.method, url) unless Link.own?(url)
    end

    # The request goes out over this connection.
    def sent(attempt, request, connection = nil)
      http2 = connection.respond_to?(:http2?) && connection.http2?
      attempt.started(headers_of(request, http2), http2 ? { http2: true } : {})
      follow(request.body, REQUEST, attempt) if request.body
    end

    def answered(attempt, request, response)
      headers = pairs(response.headers)
      body = response.body
      # Which it takes out of the headers.
      headers << ['content-length', body.length] if body&.length && headers.none? { |name, _| name == 'content-length' }
      attempt.answered(response.status, response.respond_to?(:reason) ? response.reason : nil, headers)
      # After an upgrade it is no longer HTTP.
      return attempt.finished if body.nil? || body.empty? || request.protocol || response.status == 101
      follow(body, RESPONSE, attempt)
    end

    # A request that gets the answer of a rule from the collector.
    def for_collector(attempt, request)
      headers = ::Protocol::HTTP::Headers.new(Mocks.headers(pairs(request.headers)))
      ::Protocol::HTTP::Request.new('http', nil, request.method, Mocks.path(attempt.rule), nil, headers, request.body)
    end

    # The answer. Nil if the collector is gone.
    def ask_collector(request)
      ::Async::HTTP::Client.new(::Async::HTTP::Endpoint.parse("http://127.0.0.1:#{Link::PORT}")).call(request)
    rescue SystemCallError
      nil
    end

    # A rule wants the app to get this later.
    def hold_back(client, rule)
      limit = client.endpoint.timeout if client.endpoint.respond_to?(:timeout)
      return if Watch.hold_back(rule, limit) { |seconds| pause(seconds) }
      raise defined?(::IO::TimeoutError) ? ::IO::TimeoutError : ::Async::TimeoutError, 'Blocking operation timed out!'
    end

    # The app gets the response, or the rest of its body, after the block. If a
    # timeout strikes in there it doesn't, and the client would wait forever for
    # the connection to be free again.
    def or_close(response)
      done = false
      yield
      done = true
    ensure
      response.close unless done
    end

    # Without a scheduler, which came with async 2, nothing else would go on during a plain sleep.
    def pause(seconds)
      Fiber.respond_to?(:scheduler) ? sleep(seconds) : ::Async::Task.current.sleep(seconds)
    end

    private

    def follow(body, with, attempt)
      body.instance_variable_set(:@_netbridge_attempt, attempt)
      body.extend(with)
    end

    def pairs(headers)
      headers.enum_for(:each).to_a
    end

    # The way they go out. The client adds some to those that the request has.
    def headers_of(request, http2)
      headers = pairs(request.headers)
      headers.unshift(['host', request.authority]) unless http2
      if (length = request.body&.length) then headers << ['content-length', length]
      elsif request.body && !http2 then headers << ['transfer-encoding', 'chunked']
      end
      headers
    end

    def patch_client(client)
      client.class_eval do
        def call(request)
          attempt = AGENT.quiet { OnAsyncHttp.attempt_for(self, request) }
          return _netbridge_call_with(nil, request)[0] unless attempt
          attempt.during do
            raise Watch.refused(attempt.rule) { |seconds| OnAsyncHttp.pause(seconds) } if attempt.refused?
            if attempt.mocked?
              AGENT.quiet { OnAsyncHttp.sent(attempt, request) }
              other = AGENT.quiet { OnAsyncHttp.for_collector(attempt, request) }
              response = OnAsyncHttp.ask_collector(other) if other
              attempt.without_rule unless response
            end
            response, attempt = _netbridge_call_with(attempt, request) unless response
            OnAsyncHttp.or_close(response) do
              attempt.during { OnAsyncHttp.hold_back(self, attempt.rule) } if attempt&.hold_back?
              AGENT.quiet { OnAsyncHttp.answered(attempt, request, response) if attempt }
            end
            response
          end
        end

        protected

        # Once for each time that the client tries.
        def make_response(request, connection, *args)
          attempt = Thread.current[NEXT]
          attempt = Thread.current[NEXT] = AGENT.quiet { OnAsyncHttp.attempt_for(self, request) } if attempt.nil? || attempt.over?
          return _netbridge_make_response(request, connection, *args) unless attempt
          attempt.during do
            AGENT.quiet { OnAsyncHttp.sent(attempt, request, connection) }
            _netbridge_make_response(request, connection, *args)
          end
        end

        private

        # Returns the response, and the attempt that got it.
        def _netbridge_call_with(attempt, request)
          outer, Thread.current[NEXT] = Thread.current[NEXT], attempt
          response = _netbridge_call(request)
          [response, Thread.current[NEXT]]
        ensure
          Thread.current[NEXT] = outer
        end
      end
    end
  end
end
