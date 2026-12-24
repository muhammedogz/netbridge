# frozen_string_literal: true

# A request on a connection and the response to it, from the bytes that go over
# that connection. Clients differ in how they send and read, but not in those.
class Exchange
  extend Quiet

  # What it is at: there is no response yet, its body comes, nothing more to come.
  WAITING, BODY, OVER = 0, 1, 2
  # Ruby may throw a timeout, which nobody can rescue on the way.
  TIMEOUT = 'Timeout::Error: execution expired'

  attr_reader :rule

  # `began`: when it did, if that was earlier.
  def initialize(method, url, began = nil)
    @method = method.to_s.upcase
    @url = url
    @began = began
    @rule = Mocks.rule_for(@method, url)
    @call = nil
    @at = WAITING
    # The header blocks, as long as there is more to come of them.
    @request_head = ''.b
    @response_head = ''.b
    # What takes the sizes out of a body in chunks.
    @request_chunks = nil
    @response_chunks = nil
    # Bytes that the response still has, if it says how many.
    @left = nil
    # Whether any of its body has come.
    @has_body = false
    # What went wrong with the request, as long as there may be an answer to it.
    @error = nil
    # What the app was already dealing with is not why this one fails.
    @earlier = $!
    # Whether a rule has held back the response. It does so once.
    @held_back = diverted? || @rule.nil?
  end

  def over?
    @at == OVER
  end

  # Whether there is no response yet.
  def waiting?
    @at == WAITING
  end

  # Whether a rule keeps the request from the real backend.
  def diverted?
    mocked? || refused?
  end

  # Whether the collector answers it.
  def mocked?
    !@rule.nil? && Mocks.action(@rule) == 'response'
  end

  def refused?
    !@rule.nil? && Mocks.action(@rule) == 'fail'
  end

  # The collector is gone, so the request goes to the backend after all.
  def without_rule
    @rule = nil
    @held_back = true
  end

  quietly def started(headers)
    @call ||= Call.new(@method, @url, headers, rule: @rule, began: @began)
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
      return answered if @held_back || !@response_head.match?(Wire::HEAD)
      @held_back = true
      :too_early
    end
  end

  quietly def go_on
    answered
  end

  # The server closed the connection.
  quietly def cut_off(error)
    if @at == WAITING then failed(error)
    elsif @at == BODY
      @response_chunks || @left ? failed('the connection closed before the response was complete') : finish
    end
  end

  # -------------------------------------------------------------------------
  # The end
  # -------------------------------------------------------------------------

  # What raises an error in the block is why there is no response.
  def during
    done = false
    result = yield
    done = true
    result
  ensure
    failed(AGENT.reason) unless done
  end

  # The app gets this error. Without one it is a timeout.
  quietly def failed(error = nil)
    return if over?
    @at = OVER
    error = @error || TIMEOUT if error.nil? || error.equal?(@earlier)
    started([])
    @call.failed(error)
  end

  # The server has closed the connection while the request was sent. It may have answered before that.
  quietly def interrupted(error)
    @error = error
  end

  # The app has no more use for the connection.
  quietly def dropped(error)
    if @at == BODY
      # Time can also be up while the client does something with what has come.
      late?(error) ? failed(error) : finish(@has_body)
    elsif @at == WAITING
      error = nil if error.equal?(@earlier)
      failed(@error || error || 'closed before a response came')
    end
  end

  private

  # Clients have classes of their own for that.
  def late?(error)
    error.is_a?(Exception) && !error.equal?(@earlier) && error.class.name.to_s.include?('Timeout')
  end

  def sent_body(data)
    @call&.request_body(@request_chunks ? @request_chunks.feed(data.b) : data)
  end

  def answered
    while (head = Wire.take_head(@response_head))
      status, reason = head.match(Wire::STATUS)&.captures
      return unless status # the client will say so
      status = status.to_i
      next if status < 200 # it only tells to wait for another
      headers = Wire.headers(head)
      body, @response_head = @response_head, nil
      started([])
      @call.response(status, reason, headers)
      @at = BODY
      if @method == 'HEAD' || [204, 304].include?(status) then @left = 0
      elsif Wire.chunked?(headers) then @response_chunks = Wire::Dechunker.new
      else @left = Wire.length(headers)
      end
      @left == 0 ? finish : received_body(body)
      return
    end
  end

  def received_body(data)
    return if data.empty?
    @has_body = true
    if @response_chunks
      @call.response_body(@response_chunks.feed(data))
      finish if @response_chunks.done
    elsif @left
      @call.response_body(data.byteslice(0, @left))
      @left = [0, @left - data.bytesize].max
      finish if @left.zero?
    else
      @call.response_body(data)
    end
  end

  def finish(cancelled = false)
    @at = OVER
    @call.ended(cancelled)
  end
end
