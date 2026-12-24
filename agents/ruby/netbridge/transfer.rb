# frozen_string_literal: true

# A transfer of libcurl, from what that tells a debug function. That is all it
# sends and gets, and more than its clients know: the headers that it adds, and
# where it goes if it follows a redirect.
class Transfer
  # libcurl calls Ruby in the middle of its work, and a timeout of the app would
  # leave it there. So that strikes once libcurl is done, or when a callback of
  # the app waits for something.
  LATER = { Object => :on_blocking }.freeze
  # How long to sleep at a time while a rule holds a response back.
  NAP = 0.01

  # One request of it, and the response to that.
  class Hop < Exchange
    def initialize(verb, url, began, from)
      super(verb, url, began)
      @from = from
      @http2 = false
    end

    # Whether all of its headers have gone out.
    def sent?
      @request_head.nil?
    end

    # The first line that goes out has what was only a guess before.
    def begins(line)
      @method = line[/\A[^ ]+/].upcase
      @http2 = line.match?(/ HTTP\/[23]/)
    end

    def started(headers, more = {})
      super(headers, more.merge(from: @from, http2: @http2))
    end
  end

  # The lines of the app, and the request that it is at.
  def self.here
    [Stack.lines, Context.current]
  end

  # `from`: where the app has asked for it. The block tells which URL it is at.
  def initialize(verb, url, from = nil, &where)
    @from = from || Transfer.here
    @hop = Hop.new(verb, url, AGENT.now, @from)
    @where = where
    # Whether libcurl has done anything for it, and whether it only asks a proxy for the way.
    @begun = @tunnel = false
    # Whether a rule has held the response back for longer than the app waits, and
    # whether a timeout has struck while it did. The app gets nothing after that.
    @late = @struck = false
    # What the app itself doesn't let strike now. That may take until after the response.
    @kept = Thread.pending_interrupt?
  end

  def rule
    @hop.rule
  end

  def diverted?
    @hop.diverted?
  end

  def refused?
    @hop.refused?
  end

  def without_rule
    @hop.without_rule
  end

  def over?
    @hop.over?
  end

  def late?
    @late
  end

  # `kind`: nil if that isn't about bytes. `limit`: the seconds after which the app doesn't wait any longer.
  def heard(kind, data, limit = nil)
    @begun = true
    return if @late || @struck
    return unless AGENT.quiet { Link.together { hear(kind, data) } } == :too_early
    AGENT.quiet { pause(Mocks.delay(rule), limit) }
    @hop.go_on unless @late || @struck
  end

  # What raises an error in the block is why there is no response.
  def during(&block)
    @hop.during(&block)
  end

  # It is done.
  def finished
    return @hop.failed if @struck
    @hop.waiting? ? @hop.failed('closed before a response came') : @hop.finished
  end

  def failed(error)
    @hop.failed(error)
  end

  # The app doesn't want the rest.
  def dropped(error = nil)
    @hop.dropped(error) if @begun
  end

  private

  def hear(kind, data)
    case kind
    when :header_out
      @tunnel = data.start_with?('CONNECT ')
      return if @tunnel
      follow if @hop.sent?
      @hop.begins(data) if data.match?(/\A[^\r\n]* HTTP\/\d/n)
      @hop.sent(data)
    when :data_out then @hop.sent(data) unless @tunnel
    # After the body there may be trailers.
    when :header_in then @hop.received(data) if !@tunnel && @hop.waiting?
    when :data_in then @hop.received(data) unless @tunnel || @hop.waiting?
    end
  end

  # It goes on with another request.
  def follow
    @hop.dropped(nil)
    @hop = Hop.new('GET', Transfer.shown(@where.call), nil, @from)
    # libcurl is on its way already.
    @hop.without_rule if @hop.diverted?
  end

  # libcurl takes no break, so the others that it is at have to wait too.
  def pause(seconds, limit)
    late = !limit.nil? && seconds > limit
    till = AGENT.now + (late ? limit : seconds)
    sleep(NAP) until AGENT.now >= till || (@struck = !@kept && Thread.pending_interrupt?)
    @late = late && !@struck
  end

  class << self
    # A URL without the name and the password that may be in it. Nil if it isn't one of HTTP.
    def shown(url)
      url = "http://#{url}" unless url.empty? || url.include?('://')
      return unless url.match?(/\Ahttps?:\/\//i)
      url.sub(/#.*/m, '').sub(/\A([^:]+:\/\/)[^\/?@]*@/, '\1')
    end

    # Where a request goes that a rule keeps from its backend. The method and the headers stay.
    def detour(transfer)
      return "http://127.0.0.1:#{nobody}/" if transfer.refused?
      "#{collector}#{Mocks.path(transfer.rule)}?token=#{Link::TOKEN}"
    end

    # A URL that libcurl has put together from there. The app gets it as it would be at the backend.
    def back(url, real)
      url.start_with?("#{collector}/") ? real[/\A[^:]+:\/\/[^\/?]*/] + url[collector.size..-1] : url
    end

    private

    def collector
      "http://127.0.0.1:#{Link::PORT}"
    end

    # A port that belongs to this process, and that nobody listens at. It is the one of
    # a connection, as macOS doesn't answer at all at a port that was only bound.
    def nobody
      AGENT.state[:nobody] ||= begin
        server = ::Socket.new(:INET, :STREAM).tap { |socket| socket.bind(::Addrinfo.tcp('127.0.0.1', 0)) }
        server.listen(1)
        client = ::Socket.new(:INET, :STREAM).tap { |socket| socket.connect(server.local_address) }
        [client, server.accept[0]]
      ensure
        server&.close
      end
      AGENT.state[:nobody][0].local_address.ip_port
    end
  end
end
