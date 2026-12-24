# frozen_string_literal: true

# The connection of a client that does without Net::HTTP. Each client has an
# object of its own for that, with a few methods to read and to write. An
# exchange sees what goes through these. The object stays what it is. TLS and the
# way through a proxy are behind it, so nothing in here is about them.
class Watch
  class << self
    # What objects of one kind are extended with. Methods in `reads` return what
    # has come, or something else than text at the end. Those in `writes` take
    # what goes out, and return the number of bytes if that may not be all.
    def kind(reads, writes)
      Module.new do
        define = ->(code) { class_eval(code, '<internal:netbridge/watch.rb>', __LINE__) }
        reads.each { |name| define["def #{name}(*args) @_netbridge_watch.read(self) { super } end"] }
        writes.each { |name| define["def #{name}(data) @_netbridge_watch.write(data) { |bytes| super(bytes) } end"] }
        define['def close(*args) @_netbridge_watch.close { super } end']
      end
    end

    # Has an exchange see what goes through `io` from now on. `client` is the
    # part of ours for it, and knows how long a rule may hold back an answer.
    def follow(io, client, exchange)
      unless io.instance_variable_defined?(:@_netbridge_watch)
        io.instance_variable_set(:@_netbridge_watch, new(client))
        io.extend(client::WATCHED)
      end
      io.instance_variable_get(:@_netbridge_watch).add(exchange)
    end

    # The error for a request that a rule has fail, the way Ruby has it when nobody listens there.
    def refused(rule)
      sleep(Mocks.delay(rule))
      Errno::ECONNREFUSED.new(rule['fail'])
    end

    # Wait as long as a rule wants to. Returns false if the app doesn't wait any longer than `limit`.
    def hold_back(rule, limit = nil)
      delay = Mocks.delay(rule)
      sleep(limit ? [delay, limit].min : delay)
      limit.nil? || delay <= limit
    end
  end

  def initialize(client)
    @client = client
    # Several if the app sends the next request before it has read the answer to the last one.
    @exchanges = []
    # How the server ended the connection, if there was no response yet.
    @end = nil
    # Bytes at the start of what is written next that the exchange has seen already.
    @ahead = 0
  end

  def add(exchange)
    @exchanges.reject!(&:over?)
    @exchanges << exchange
    @ahead = 0
  end

  # The block reads.
  def read(io)
    exchange = @exchanges.find { |one| !one.over? }
    return yield unless exchange
    came = false
    data = yield
    came = true
    if !data.is_a?(String)
      # The client says what is wrong, or closes the connection.
      exchange.waiting? ? @end = 'EOFError: end of file reached' : exchange.cut_off(nil)
    elsif exchange.received(data) == :too_early
      came = false
      @client.hold_back(io, exchange.rule)
      came = true
      exchange.go_on
    end
    data
  ensure
    if exchange && !came
      $!.is_a?(EOFError) ? exchange.cut_off($!) : exchange.failed(AGENT.reason)
    end
  end

  # The block writes what it is given.
  def write(data)
    exchange = @exchanges.last
    return yield(data) if exchange.nil? || exchange.over?
    written = false
    other = exchange.sent(@ahead.zero? ? data : data.byteslice(@ahead, data.bytesize))
    result = other ? write_all(other) { |part| yield(part) } && data.bytesize : yield(data)
    written = true
    @ahead = result.is_a?(Integer) ? [0, data.bytesize - result].max : 0
    result
  ensure
    if exchange && !written
      $!.is_a?(Errno::EPIPE) ? exchange.interrupted($!) : exchange.failed(AGENT.reason)
    end
  end

  # The block closes the connection.
  def close
    error = @end || $!
    yield
  ensure
    @exchanges.each { |one| one.dropped(error) unless one.over? }
  end

  private

  def write_all(data)
    result = yield(data)
    while result.is_a?(Integer) && result < data.bytesize
      data = data.byteslice(result, data.bytesize)
      result = yield(data)
    end
    true
  end
end
