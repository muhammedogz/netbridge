# frozen_string_literal: true

# A request and the response to it, one time that it is sent. A client that has
# these in parts tells of each part. For what goes over a connection as bytes
# there is Exchange, which finds the parts in them.
class Attempt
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

  # -------------------------------------------------------------------------
  # Its parts
  # -------------------------------------------------------------------------

  # `more`: what else there is to say of it, see Call.
  quietly def started(headers, more = {})
    @call ||= Call.new(@method, @url, headers, { rule: @rule, began: @began }.merge(more))
  end

  quietly def request_body(data)
    @call&.request_body(data)
  end

  # The status and the headers are in.
  quietly def answered(status, reason, headers)
    return unless waiting?
    started([])
    @call.response(status, reason, headers)
    @at = BODY
  end

  quietly def response_body(data)
    return if @at != BODY || data.empty?
    @has_body = true
    @call.response_body(data)
  end

  # Whether to wait before the app gets the response, as a rule says. That is so once.
  def hold_back?
    return false if @held_back
    @held_back = true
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

  # `cancelled`: the app didn't want the rest of the body.
  quietly def finished(cancelled = false)
    return if over?
    @at = OVER
    @call.ended(cancelled)
  end

  # The app gets this error. Without one it is a timeout.
  quietly def failed(error = nil)
    return if over?
    @at = OVER
    error = @error || TIMEOUT if error.nil? || error.equal?(@earlier)
    started([])
    @call.failed(error)
  end

  # The app has no more use for the connection.
  quietly def dropped(error)
    # A timeout that Ruby throws is no error on its way out.
    error = Thread.current[THROWN] || error
    if @at == BODY
      # Time can also be up while the client does something with what has come.
      late?(error) ? failed(error) : finished(@has_body)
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
end
