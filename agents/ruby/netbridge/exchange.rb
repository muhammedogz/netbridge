# frozen_string_literal: true

# A request on a connection and the response to it, from the bytes that go over
# that connection. Clients differ in how they send and read, but not in those.
class Exchange < Attempt
  def initialize(*)
    super
    # The header blocks, as long as there is more to come of them.
    @request_head = ''.b
    @response_head = ''.b
    # What takes the sizes out of a body in chunks.
    @request_chunks = nil
    @response_chunks = nil
    # Bytes that the response still has, if it says how many.
    @left = nil
  end

  # -------------------------------------------------------------------------
  # The request
  # -------------------------------------------------------------------------

  # Look at bytes of the request. Returns what to send in their place, if anything.
  quietly def sent(data)
    data = data.b unless data.encoding == Encoding::BINARY
    unless @request_head
      sent_body(data)
      return
    end
    @request_head << data
    head = Wire.take_head(@request_head) or return
    body, @request_head = @request_head, nil
    headers = Wire.headers(head)
    @request_chunks = Wire::Dechunker.new if Wire.chunked?(headers)
    @call ? @call.request_headers(headers) : started(headers)
    sent_body(body)
    Mocks.head(@rule, @method, headers) + body if diverted?
  end

  # -------------------------------------------------------------------------
  # The response
  # -------------------------------------------------------------------------

  # Look at bytes that came in. Returns `:too_early` if a rule wants the response
  # to come later. After that, go_on looks at them.
  quietly def received(data)
    data = data.b unless data.encoding == Encoding::BINARY
    case @at
    when BODY then received_body(data)
    when WAITING
      @response_head << data
      return read_head if @held_back || !@response_head.match?(Wire::HEAD)
      @held_back = true
      :too_early
    end
  end

  quietly def go_on
    read_head
  end

  # The server closed the connection.
  quietly def cut_off(error)
    if @at == WAITING then failed(error)
    elsif @at == BODY
      @response_chunks || @left ? failed('the connection closed before the response was complete') : finished
    end
  end

  # The server has closed the connection while the request was sent. It may have answered before that.
  quietly def interrupted(error)
    @error = error
  end

  private

  def sent_body(data)
    request_body(@request_chunks ? @request_chunks.feed(data.b) : data)
  end

  def read_head
    while (head = Wire.take_head(@response_head))
      status, reason = head.match(Wire::STATUS)&.captures
      return unless status # the client will say so
      status = status.to_i
      next if status < 200 # it only tells to wait for another
      headers = Wire.headers(head)
      body, @response_head = @response_head, nil
      answered(status, reason, headers)
      if @method == 'HEAD' || [204, 304].include?(status) then @left = 0
      elsif Wire.chunked?(headers) then @response_chunks = Wire::Dechunker.new
      else @left = Wire.length(headers)
      end
      @left == 0 ? finished : received_body(body)
      return
    end
  end

  def received_body(data)
    return if data.empty?
    if @response_chunks
      response_body(@response_chunks.feed(data))
      # A chunk may have begun, with nothing in it yet.
      @has_body = true
      finished if @response_chunks.done
    elsif @left
      response_body(data.byteslice(0, @left))
      @left = [0, @left - data.bytesize].max
      finished if @left.zero?
    else
      response_body(data)
    end
  end
end
