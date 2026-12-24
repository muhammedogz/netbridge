# frozen_string_literal: true

# gRPC: the calls that an app makes with the gem grpc, and those that its own
# servers get.
#
# The gem is written in C, with Ruby around it. Whatever goes over the
# connection goes through one method in between, Core::Call#run_batch. It gets a
# list of what is to be sent and received, and returns once that is done.
module Grpc
  HEADERS = [['content-type', 'application/grpc']].freeze
  # The methods for each kind of call, and whether the requests and the responses are a stream.
  KINDS = { request_response: [false, false], client_streamer: [true, false], server_streamer: [false, true], bidi_streamer: [true, true] }.freeze
  # `dns:shop:50051`, `dns://8.8.8.8/shop:50051`, `ipv4:10.0.0.1:50051`, `unix:/run/shop.sock`, `shop:50051`
  TARGET = %r{\A(?:(dns|ipv[46]|unix|\w[\w+.-]*(?=://)):)?(.*)\z}m.freeze
  OK, CANCELLED, UNKNOWN = 0, 1, 2
  # How a call ends that the app gave up, or for which there was no time or no
  # connection. A server can say the same, and the gem doesn't tell which it was.
  WITHOUT_ANSWER = [CANCELLED, 4, 14].freeze

  class << self
    def patch(_)
      Tasks.follow_threads
      return if Patch.kept?(::GRPC::Core::Call, :run_batch)
      patch_core(::GRPC::Core)
      patch_calls
      patch_servers
    end

    # What is noted in one of the gem's objects.
    def note(object, value)
      object.instance_variable_set(:@_netbridge, value)
    end

    def noted(object)
      object.instance_variable_get(:@_netbridge) if object.instance_variable_defined?(:@_netbridge)
    end

    # The call that an ActiveCall is there for.
    def call_of(active)
      active.instance_variable_get(:@call)
    end

    # A call that a client has made, but not begun. Without one the client couldn't make it.
    # `earlier`: the error that the app was already dealing with. It is not why this call fails.
    def made(stub, method, marshal, active, earlier)
      target, is_secure = noted(stub.instance_variable_get(:@ch))
      rpc = Rpc.new(url_of(target, is_secure, method), noted(marshal), earlier)
      active ? note(call_of(active), rpc) : rpc.failed(AGENT.reason)
    end

    # A request that a server is about to have the app handle.
    def got(server, rpc)
      note(rpc.call, Served.new(noted(server.instance_variable_get(:@server)) || {}, rpc))
    end

    # The url that a call has over HTTP/2.
    def url_of(target, is_secure, method)
      kind, host = TARGET.match(target.to_s).captures
      if kind == 'unix' then host = "unix:#{host.sub(%r{\A//(?=/)}, '')}:"
      else
        # There can be a server in front of it to ask for the address, and there can be several addresses.
        host = host.sub(%r{\A//(?:[^/]*/)?}, '').split(',')[0].to_s.delete_suffix(is_secure ? ':443' : ':80')
      end
      "#{is_secure ? 'https' : 'http'}://#{host}#{method}"
    end

    # Metadata as headers. Values of a name that ends like this go over the wire in base64.
    def pairs(metadata)
      (metadata || {}).flat_map do |name, values|
        Array(values).map { |value| [name.to_s, name.to_s.end_with?('-bin') ? [value].pack('m0') : value.to_s] }
      end
    end

    # How a call ended.
    def outcome(status)
      grpc = { code: status.code.is_a?(Integer) && status.code.between?(0, 16) ? status.code : UNKNOWN }
      text = status.details.to_s
      grpc[:message] = text.dup.force_encoding(Encoding::UTF_8) unless text.empty?
      { grpc: grpc, trailers: pairs(status.metadata) }
    end

    private

    def patch_core(core)
      Patch.keep(core::Channel, :initialize)
      core::Channel.class_eval do
        def initialize(target, options, credentials)
          _netbridge_initialize(target, options, credentials)
          AGENT.quiet { Grpc.note(self, [target, !credentials.is_a?(Symbol)]) }
        end
        private :initialize
      end

      Patch.keep(core::Server, :add_http2_port)
      core::Server.class_eval do
        def add_http2_port(address, credentials)
          port = _netbridge_add_http2_port(address, credentials)
          # For a Unix socket it is 1.
          AGENT.quiet { (Grpc.noted(self) || Grpc.note(self, {}))[port] = !credentials.is_a?(Symbol) if port > 1 }
          port
        end
      end

      Patch.keep(core::Call, :run_batch, :cancel, :close)
      core::Call.class_eval do
        def run_batch(operations)
          rpc = @_netbridge if defined?(@_netbridge)
          return _netbridge_run_batch(operations) unless rpc
          rpc.sending(operations)
          done = false
          result = _netbridge_run_batch(operations)
          done = true
          rpc.received(operations, result)
          result
        ensure
          rpc.interrupted(AGENT.reason) if rpc && !done
        end

        def cancel
          _netbridge_cancel
        ensure
          rpc = @_netbridge if defined?(@_netbridge)
          rpc&.cancelled
        end

        # The gem does that once there is nothing more to send or to receive.
        def close
          rpc = @_netbridge if defined?(@_netbridge)
          error = $!
          _netbridge_close
        ensure
          rpc&.closed(error)
        end
      end
    end

    def patch_calls
      # What turns messages into bytes has no name for them. This knows the types.
      Patch.keep(::GRPC::RpcDesc, :marshal_proc)
      ::GRPC::RpcDesc.class_eval do
        def marshal_proc
          marshal = _netbridge_marshal_proc
          AGENT.quiet { Grpc.note(marshal, self) }
          marshal
        end
      end

      Patch.keep(::GRPC::ClientStub, :new_active_call)
      ::GRPC::ClientStub.class_eval do
        def new_active_call(method, marshal, *rest)
          earlier = $!
          active = _netbridge_new_active_call(method, marshal, *rest)
        ensure
          AGENT.quiet { Grpc.made(self, method, marshal, active, earlier) }
        end
        ruby2_keywords(:new_active_call)
        private :new_active_call
      end

      Patch.keep(::GRPC::ActiveCall, *KINDS.keys)
      KINDS.each do |name, streams|
        ::GRPC::ActiveCall.class_eval(<<-RUBY, '<internal:netbridge/on_grpc.rb>', __LINE__ + 1)
          def #{name}(*args, &block)
            rpc = AGENT.quiet { Grpc.noted(@call) }
            rpc&.streams(*#{streams})
            done = false
            result = _netbridge_#{name}(*args, &block)
            done = true
            result
          ensure
            rpc.failed(AGENT.reason) if rpc && !done
          end
          ruby2_keywords(:#{name})
        RUBY
      end
    end

    def patch_servers
      Patch.keep(::GRPC::RpcServer, :new_active_server_call)
      ::GRPC::RpcServer.class_eval do
        def new_active_server_call(rpc)
          active = _netbridge_new_active_server_call(rpc)
          AGENT.quiet { Grpc.got(self, rpc) if active }
          active
        end
      end

      Patch.keep(::GRPC::RpcDesc, :run_server_method)
      ::GRPC::RpcDesc.class_eval do
        def run_server_method(active, *rest)
          served = AGENT.quiet { Grpc.noted(Grpc.call_of(active)) }
          request = served&.request
          return _netbridge_run_server_method(active, *rest) unless request
          Context.during(request) { _netbridge_run_server_method(active, *rest) }
        ensure
          request&.failed(Inbound::CLOSED)
        end
      end
    end
  end

  # A call that the app makes.
  class Rpc
    extend Quiet
    OPS = ::GRPC::Core::CallOps

    # `desc`: the types of its messages, if they are known.
    def initialize(url, desc, earlier)
      @url = url
      @desc = desc
      @streams = [desc&.input, desc&.output].map { |type| type.is_a?(::GRPC::RpcDesc::Stream) }
      @call = nil
      @is_answered = false
      # What kept the gem from sending or receiving something. It may still find out how the call ended.
      @error = nil
      @earlier = earlier
    end

    def streams(*streams)
      @streams = streams
    end

    # The first thing to be sent is the metadata, which interceptors may have changed.
    quietly def sending(operations)
      start(operations[OPS::SEND_INITIAL_METADATA])
      message('request', @desc&.input, operations[OPS::SEND_MESSAGE])
    end

    quietly def received(_operations, result)
      metadata = Grpc.pairs(result.metadata)
      answered(metadata) unless metadata.empty?
      message('body', @desc&.output, result.message)
      ended(result.status) if result.status
    end

    quietly def interrupted(error)
      @error = error || Exchange::TIMEOUT
    end

    # The app has no more use for it. It may not ask how the call ended then.
    quietly def cancelled
      return unless @call
      if @is_answered then @call.finished('end', cancelled: true, grpc: { code: CANCELLED })
      else @call.finished('error', error: 'CANCELLED', grpc: { code: CANCELLED })
      end
    end

    # The app may have left in the middle of a stream.
    quietly def closed(error)
      return if @call.nil? || @call.over
      @is_answered && @error.nil? ? cancelled : failed(@error || error)
    end

    # The app gets this error, and without one it is a timeout. If the server has said so, that is known already.
    quietly def failed(error)
      start(nil)
      @call.failed(error.nil? || error.equal?(@earlier) ? @error || Exchange::TIMEOUT : error)
    end

    private

    def start(metadata)
      @call ||= Call.new('POST', @url, HEADERS + Grpc.pairs(metadata), source: 'grpc', streams: @streams)
    end

    def answered(metadata)
      @call.response(200, '', metadata) unless @is_answered
      @is_answered = true
    end

    def message(phase, type, data)
      return unless data
      answered([]) if phase == 'body'
      type = type.type if type.is_a?(::GRPC::RpcDesc::Stream)
      # The app can have messages of its own kind.
      type = type.respond_to?(:descriptor) ? type.descriptor : nil
      # Without that the collector shows the numbers of the fields.
      AGENT.quiet { Link.describe(type) } if type
      @call.message(phase, type&.name, data)
    end

    def ended(status)
      how = Grpc.outcome(status)
      if @is_answered || how[:trailers].any? || !WITHOUT_ANSWER.include?(how[:grpc][:code]) then @call.finished('end', how)
      else @call.finished('error', error: how[:grpc][:message].to_s, **how)
      end
    end
  end

  # A request that a server of the app got.
  class Served
    extend Quiet
    OPS = ::GRPC::Core::CallOps

    # `ports`: those of the server, and whether they encrypt.
    def initialize(ports, rpc)
      @ports = ports
      @rpc = rpc
      @request = nil
      @headers = []
    end

    # None if it is already being looked after.
    quietly def request
      host = @rpc.host.to_s
      port = host[/:(\d+)\z/, 1].to_i
      # The client can have another name for it, as when it goes through a proxy.
      port = @ports.keys[0] if !@ports.key?(port) && @ports.size == 1
      host = "localhost:#{port}" if host.empty?
      is_secure = @ports.fetch(port) { @ports.any? && @ports.values.all? }
      headers = HEADERS + Grpc.pairs(@rpc.metadata)
      @request = Inbound.receive('POST', Grpc.url_of(host, is_secure, @rpc.method), headers, port, true)
    end

    quietly def sending(operations)
      metadata = operations[OPS::SEND_INITIAL_METADATA]
      @headers = Grpc.pairs(metadata) if metadata
    end

    # What was to be sent is on its way.
    quietly def received(operations, _result)
      status = operations[OPS::SEND_STATUS_FROM_SERVER]
      @request&.finished('end', headers: @headers, **Grpc.outcome(status)) if status
    end

    # The app may go on without the client. See run_server_method for the end of it.
    def interrupted(_error); end

    def cancelled; end

    def closed(_error); end
  end
end
