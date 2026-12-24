# frozen_string_literal: true

# One call, as it is told to the collector. Every method sends a message. After
# the last one they do nothing. Only the first, which is when the object is made,
# may raise an error.
class Call
  extend Quiet

  # Bytes of each body that are passed on. Of the rest only their number is.
  LIMIT = (ENV['NETBRIDGE_BODY_LIMIT'] || 256 * 1024).to_i
  # Milliseconds between two messages that have nothing but that number.
  COUNT_EVERY = 100

  attr_reader :id, :over

  # `more`: `rule`, `source`, `http2`, `streams` for whether the requests and
  # the responses are one, `began` for when it did, if that was earlier, and
  # `from` for the lines and the request that it is from, if that was elsewhere.
  def initialize(method, url, headers, more = {})
    # A forked process has the rest from its parent.
    @id = "#{Process.pid}-#{Random.urandom(8).unpack1('H*')}"
    # Milliseconds since 1970. The time never jumps, as that of the system does whenever it is set.
    @since_1970 = AGENT.now(Process::CLOCK_REALTIME) - AGENT.now
    @over = false
    # For each side, the bytes that may still be passed on, and those that are only counted but not told yet.
    @room = { 'request' => LIMIT, 'body' => LIMIT }
    @counted = { 'request' => 0, 'body' => 0 }
    message = { pid: Process.pid, method: method.to_s, url: url, headers: pairs(headers) }
    inbound = more[:source] == 'inbound'
    lines, request = more[:from] || [Stack.lines, Context.current] unless inbound
    message[:stack] = lines || []
    message[:source] = more[:source] if more[:source]
    message[:http2] = true if more[:http2]
    message[:requestStream], message[:responseStream] = more[:streams] if more[:streams]
    message[:parentId] = request.id if request
    if (rule = more[:rule])
      message[:mocked] = rule['id']
      message[:mockAction] = Mocks.action(rule)
    end
    tell('start', message, more[:began])
  end

  # The headers as they go out.
  quietly def request_headers(headers)
    tell('request', { headers: pairs(headers) })
  end

  quietly def request_body(data)
    piece('request', data)
  end

  quietly def response(status, reason, headers)
    tell('response', { status: status, statusText: reason.to_s, headers: pairs(headers) })
  end

  quietly def response_body(data)
    piece('body', data)
  end

  # `cancelled`: the app didn't want the rest of the body.
  quietly def ended(cancelled = false)
    finish('end', cancelled ? { cancelled: true } : {})
  end

  quietly def failed(error)
    finish('error', { error: error.is_a?(Exception) ? describe(error) : error })
  end

  # One message of a gRPC call. That counts even if it is empty. `type`: the full name of its type, if it has one.
  quietly def message(phase, type, data)
    piece(phase, data, type ? { type: type } : {})
  end

  # The end, with more to say of it.
  quietly def finished(phase, message)
    finish(phase, message)
  end

  private

  def tell(phase, message, at = nil)
    return if @over
    message[:id] = @id
    message[:phase] = phase
    message[:ts] = @told_at = (@since_1970 + (at || AGENT.now)) * 1000
    Link.tell(message)
  end

  # `more`: what else there is to say of it, if it counts by itself.
  def piece(phase, data, more = nil)
    size = data.bytesize
    return if @over || (size.zero? && more.nil?)
    part = data.byteslice(0, @room[phase])
    @room[phase] -= part.bytesize
    size += @counted[phase]
    if size > 0 && part.empty? && (@since_1970 + AGENT.now) * 1000 - @told_at < COUNT_EVERY
      @counted[phase] = size
      return
    end
    @counted[phase] = 0
    message = more || {}
    message[:body] = [part].pack('m0') if size.zero? || !part.empty?
    message[:size] = size if size > part.bytesize
    tell(phase, message)
  end

  def finish(phase, message)
    tell('request', { size: @counted['request'] }) if @counted['request'] > 0
    message[:size] = @counted['body'] if @counted['body'] > 0
    tell(phase, message)
    @over = true
  end

  # Headers as a list of names and values. A value can be a list in turn.
  def pairs(headers)
    headers.flat_map { |name, values| Array(values).map { |value| [name.to_s, value.to_s] } }
  end

  # An error the way Ruby prints it.
  def describe(error)
    # What a timeout is raised as, before the app gets to see it.
    name = error.class.name == 'Timeout::ExitException' ? 'Timeout::Error' : error.class.name
    # Net::HTTP adds the connection to its timeouts: `with #<TCPSocket:fd 6, …>`.
    message = Json.text(error.message).sub(/ with #<[^\n]*>\z/, '')
    message.start_with?(name) ? message : "#{name}: #{message}"
  end
end
