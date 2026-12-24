# frozen_string_literal: true

# The connection to the collector: one POST to /ingest that stays open, with a
# line of JSON for each message. The answer to it is the list of mock rules, and
# again that list whenever it changes.
#
# - Messages go out as they come, so what a process did right before it crashed
#   is known. When the process ends, so does the connection: that tells the
#   collector that calls which are still open won't finish.
# - The app waits for the collector twice at most, and not for long: with the
#   first call, as there may be a mock rule for it, and when it ends. If the
#   collector is slow to answer, or to take in what there is, a thread writes the
#   rest. There is one only for that long.
# - It uses no more of Ruby's sockets than what is written in C. The rest is in
#   a file that loads a gem.
class Link
  PORT = ENV['NETBRIDGE_PORT'].to_i
  TOKEN = ENV['NETBRIDGE_TOKEN'].to_s.freeze

  HEAD = [
    'POST /ingest HTTP/1.1',
    "host: 127.0.0.1:#{PORT}",
    'content-type: application/x-ndjson',
    "x-netbridge-token: #{TOKEN}",
    # This request lasts as long as the process does.
    'x-netbridge-live: 1',
    'x-netbridge-agent: ruby',
    'transfer-encoding: chunked',
    # Once it has taken in the last of it, the collector is to close the connection: close waits for that.
    'connection: close',
    "\r\n",
  ].join("\r\n").b.freeze
  LAST_CHUNK = "0\r\n\r\n".b.freeze

  OWN_URLS = %w[127.0.0.1 localhost].map { |host| "http://#{host}:#{PORT}/".freeze }.freeze

  # Seconds that connecting may take, and that a message waits for the first answer before a thread does.
  PATIENCE = 0.3
  # Seconds that a call waits for the first list of rules, and the end of the process for all to be told.
  LONG_PATIENCE = 2.0
  # Seconds until the next try, once the collector is gone. Twice as many after each that failed.
  RETRY = 1.0
  MAX_RETRY = 60.0
  # Bytes that may wait for a slow collector. Past it messages go without their
  # bodies, past twice that not at all: a tool for debugging must never be the
  # reason why the app runs out of memory.
  MAX_UNSENT = 32 * 1024 * 1024

  # Programs for a terminal often set SIGPIPE back to what it does by default.
  # Writing to a collector that is gone would then end them.
  MACOS = RUBY_PLATFORM.include?('darwin')
  WINDOWS = RUBY_PLATFORM.match?(/mingw|mswin/)
  SO_NOSIGPIPE = 0x1022 # what macOS has for that

  # Raised in here only.
  class Gone < StandardError
  end

  class << self
    # Whether that is netbridge itself. An app may read the list of its calls, or change the mock rules.
    def own?(url)
      url.start_with?(*OWN_URLS)
    end

    # The one of this process. After a fork, that of its parent is still there.
    def current
      state = AGENT.state
      link = state[:link]
      return link if link && link.pid == Process.pid
      link&.leave
      # If several threads get here at the same time, all of them take the first.
      state[:links] << new
      state[:link] = state[:links].find { |one| one.pid == Process.pid }
    end

    # Tell the collector something.
    def tell(message)
      current.tell(message)
      current.flush unless Thread.current[:netbridge_together]
    end

    # Tell it what a type of protobuf messages looks like, and those in it, unless it knows.
    def describe(type)
      types = current.types
      return if types.key?(type.name)
      file, names = Protos.file(type, types)
      # Another thread may send such a message, too. So it is not known before the collector has heard of it.
      types.merge!(names) if current.tell({ kind: 'types', files: [[file].pack('m0')] })
    end

    # What the block tells goes out in one piece. That takes less time than one message after the other.
    def together
      this = Thread.current
      return yield if this[:netbridge_together]
      begin
        this[:netbridge_together] = true
        yield
      ensure
        this[:netbridge_together] = nil
        current.flush
      end
    end

    # The mock rules as they are now.
    def rules
      current.rules
    end

    # A new connection to the collector, or nil if nobody takes it.
    def dial
      _netbridge_require('socket.so') unless defined?(::Socket)
      socket = Socket.new(Socket::AF_INET, Socket::SOCK_STREAM, 0)
      if socket.__send__(:__connect_nonblock, Socket.pack_sockaddr_in(PORT, '127.0.0.1'), false) == :wait_writable
        # Windows takes 2 seconds to find out that nobody listens, and then has the error for something exceptional.
        raise Gone unless unscheduled { IO.select(nil, [socket], [socket], PATIENCE) }
        raise Gone unless socket.getsockopt(Socket::SOL_SOCKET, Socket::SO_ERROR).int.zero?
      end
      socket
    rescue Gone, SystemCallError, IOError
      socket&.close
      nil
    end

    # The same as a client of the app would have it.
    def hand_over
      socket = dial or return
      socket.autoclose = false # that is up to the other one
      ::TCPSocket.for_fd(socket.fileno)
    end

    # Whether the collector still answers.
    def there?
      socket = dial or return false
      socket.close
      true
    end

    # Has a fiber wait in the block, along with its thread. A scheduler would have
    # others go on, which may want to tell something as well.
    def unscheduled(&block)
      if !Fiber.respond_to?(:current_scheduler) || !Fiber.current_scheduler then yield
      elsif Fiber.respond_to?(:blocking) then Fiber.blocking(&block)
      else Fiber.new(blocking: true, &block).resume
      end
    end

    # The process ends.
    def close
      current.close if AGENT.state[:link]
    end
  end

  # `types`: the names of those that the collector knows.
  attr_reader :pid, :types

  def initialize
    @pid = Process.pid
    # Who takes out what is in there may use the connection. Unlike with a
    # Mutex, another thread can put it back, and a signal handler can ask for it.
    @turn = Thread::Queue.new << true
    @holder = nil
    @socket = nil
    # What the system knows it by.
    @file = nil
    # Whether the first list of rules has come. Only the collector sends one, and nobody else is told anything.
    @known = false
    @types = {}
    # The app doesn't wait for the collector any longer than until then.
    @wait_until = 0.0
    @retry = RETRY
    @retry_at = 0.0
    # Messages from any thread, and the bytes that go out next.
    @queue = []
    @unsent = ''.b
    @waiting = 0
    @received = ''.b
    @rules = []
    @over = false
  end

  # Put a message into the queue, unless that is one too many. Then it returns nil.
  def tell(message)
    return if @over || @waiting > 2 * MAX_UNSENT
    if @waiting > MAX_UNSENT
      body = message.delete(:body)
      message[:size] = [message[:size] || 0, body.bytesize * 3 / 4].max if body
    end
    line = Json.write(message).b
    frame = "#{(line.bytesize + 1).to_s(16)}\r\n#{line}\n\r\n"
    @waiting += frame.bytesize
    @queue << frame
  end

  # Write what is in the queue, as far as that is possible right now.
  def flush
    # Whoever has the turn also writes what others put into the queue. So nobody
    # waits here, and a signal handler can make calls at any point.
    until @queue.empty?
      return unless take_turn(0)
      left = :all
      begin
        left = write
      ensure
        pass_turn unless left == :to_a_thread
      end
      return unless left.nil?
    end
  end

  def rules
    # The first list is waited for, by all threads that make a call.
    if take_turn(@known ? 0 : @socket ? patience : LONG_PATIENCE)
      begin
        nil while (connected? || connect) && meet(patience) && read
      rescue Gone, SystemCallError, IOError
        disconnect
      ensure
        pass_turn
      end
      flush
    end
    @rules
  end

  # The process ends. Write what is left, and close without cutting anything off.
  def close
    @wait_until = AGENT.now + LONG_PATIENCE
    return unless take_turn(LONG_PATIENCE)
    @over = true
    begin
      if connected? && meet(patience)
        @queue << LAST_CHUNK
        done = write_some { wait_for(:write, patience) }
        nil while done && (read || wait_for(:read, patience)) # until it is Gone
      end
    rescue Gone, SystemCallError, IOError
      nil
    ensure
      disconnect
      pass_turn
    end
  end

  # In a process that was forked: the connection is the one of its parent.
  def leave
    return unless connected?
    @socket.close
    @socket = nil
  end

  private

  # -------------------------------------------------------------------------
  # Taking turns
  # -------------------------------------------------------------------------

  def take_turn(seconds)
    give_up_at = nil
    until free_turn?
      # A signal handler that interrupted the very one who has it would wait forever.
      return false if seconds <= 0 || @holder.equal?(Thread.current)
      give_up_at ||= AGENT.now + seconds
      return false if AGENT.now >= give_up_at
      Link.unscheduled { sleep(0.002) }
    end
    @holder = Thread.current
    true
  end

  def free_turn?
    return false if @turn.empty?
    @turn.pop(true)
    true
  rescue ThreadError # another one was faster
    false
  end

  def pass_turn
    @holder = nil
    @turn << true
  end

  # -------------------------------------------------------------------------
  # Writing
  # -------------------------------------------------------------------------

  # Write what the system takes. Returns nil if that was everything, and
  # `:to_a_thread` if a thread has the rest, and the turn with it.
  def write
    return discard unless connected? || connect
    if meet([PATIENCE, patience].min)
      return if write_some
    end
    start_thread ? :to_a_thread : :all # none can start when Ruby is about to end: see close
  rescue Gone, SystemCallError, IOError
    disconnect
  end

  # Returns whether it could write all there is. With a block, that waits until more can be written, or returns false.
  def write_some
    while something_to_write?
      count = push(@unsent)
      if count
        @waiting = [0, @waiting - count].max
        @unsent = @unsent.byteslice(count, @unsent.bytesize)
      elsif !block_given? || !yield
        return false
      end
    end
    true
  end

  def something_to_write?
    return true unless @unsent.empty?
    frames = @queue.shift(32)
    @unsent = frames.join
    @waiting = 0 if frames.empty? # threads that count at the same time may have got it wrong
    !frames.empty?
  end

  def discard
    @types = {}
    @queue.clear
    @unsent = ''.b
    @waiting = 0
    nil
  end

  # What the system took of it, or nil if it can't take any more.
  def push(data)
    count =
      if WINDOWS
        @socket.write_nonblock(data, exception: false)
      else
        @socket.__send__(:__sendmsg_nonblock, data, MACOS ? 0 : Socket::MSG_NOSIGNAL, nil, nil, false)
      end
    count unless count == :wait_writable
  end

  def start_thread
    thread = Thread.new do
      Thread.current.report_on_exception = false # here, since it can be over before the next line of the other thread
      # It has our mask for interrupts from this one. But the process may want to end while it waits.
      Thread.handle_interrupt(Object => :immediate) { write_rest }
    end
    @holder = thread
    thread.name = 'netbridge'
    thread.thread_variable_set(:fork_safe, true) # or Puma would warn of it
    true
  rescue ThreadError
    false
  end

  def write_rest
    stopped = true
    begin
      # However long that takes. What comes up in the meantime is in the queue.
      meet(nil)
      write_some { wait_for(:write, nil) }
    rescue Gone, SystemCallError, IOError
      disconnect
    rescue StandardError => error
      AGENT.trouble(error)
      disconnect
    end
    stopped = false
  ensure
    pass_turn
    # If it is stopped, the process ends, or its Ractor does. That would wait for another thread.
    flush unless stopped
  end

  # -------------------------------------------------------------------------
  # Reading
  # -------------------------------------------------------------------------

  # Wait for the first list of rules, if it hasn't come yet. Returns whether it has.
  def meet(seconds)
    return true if @known
    give_up_at = seconds && AGENT.now + seconds
    until read == :rules
      return false unless wait_for(:read, give_up_at && [0, give_up_at - AGENT.now].max)
    end
    @known = true
    AGENT.quiet { announce }
    true
  end

  # Take in what the collector sent. Returns `:rules` if that was the list, and nil if there is nothing.
  def read
    data = @socket.__send__(:__recv_nonblock, 65_536, 0, nil, false)
    return if data == :wait_readable
    raise Gone if data.nil? || data.empty?
    *lines, @received = (@received << data).split("\n", -1)
    found = true
    lines.each do |line|
      if line.start_with?('[')
        @rules = AGENT.quiet([]) { Json.read(line) }
        found = :rules
      elsif line.start_with?('HTTP/') && !line.include?(' 200 ')
        raise Gone # that is not the collector
      end
    end
    found
  end

  # Seconds that the app may still wait for the collector.
  def patience
    [0, @wait_until - AGENT.now].max
  end

  # Returns false if that takes longer.
  def wait_for(what, seconds)
    Link.unscheduled { what == :read ? IO.select([@socket], nil, nil, seconds) : IO.select(nil, [@socket], nil, seconds) } ? true : false
  end

  # -------------------------------------------------------------------------
  # Coming and going
  # -------------------------------------------------------------------------

  # Programs that go on in the background may close all files. What the app opens
  # next gets the number of ours: that one is not to be written to, nor closed.
  def connected?
    return false unless @socket
    return true if WINDOWS || file_of(@socket) == @file
    @socket.autoclose = false unless @socket.closed?
    @socket = nil
    # The next connection gets a list of its own, and has to hear of the types.
    @known = false
    @types = {}
    false
  end

  def file_of(socket)
    stat = socket.stat
    [stat.dev, stat.ino]
  rescue SystemCallError, IOError
    nil
  end

  def connect
    return false if @over || PORT.zero? || AGENT.now < @retry_at
    socket = Link.dial
    begin
      raise Gone unless socket
      socket.setsockopt(Socket::IPPROTO_TCP, Socket::TCP_NODELAY, 1)
      socket.setsockopt(Socket::SOL_SOCKET, SO_NOSIGPIPE, 1) if MACOS
      @file = file_of(socket)
      @socket = socket
      raise Gone unless push(HEAD) == HEAD.bytesize
    rescue Gone, SystemCallError, IOError
      socket&.close
      disconnect
      return false
    end
    @received = ''.b
    @wait_until = AGENT.now + LONG_PATIENCE
    true
  end

  def disconnect
    leave
    @rules = [] # nobody is there who could answer for them
    @retry = RETRY if @known
    @retry_at = AGENT.now + @retry
    @retry = [2 * @retry, MAX_RETRY].min
    @known = false
    discard
  end

  def announce
    # For a person at a terminal only: a program that runs this one may read what it prints.
    return if ENV['NETBRIDGE_QUIET'] == '1' || !AGENT.state[:main] || !STDERR.tty?
    STDERR.syswrite("[netbridge] capturing HTTP in pid #{@pid} #{WINDOWS ? '->' : "\u2192"} http://localhost:#{PORT}\n")
  end
end
