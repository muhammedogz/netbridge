# frozen_string_literal: true

# The lines of code that a call is made from.
module Stack
  # Levels to look at, and lines of the app to keep. The AWS SDK alone goes 100 levels deep.
  MAX_FRAMES = 300
  MAX_LINES = 5

  # Gems have their name and version in the path, or a part of the commit if they come from Git.
  GEM = %r{/gems/([^/]+)-(?:\d[^/]*|\h{7,40})/}.freeze
  # Gems that send what others ask them to.
  CLIENTS = /\A(?:net-(?:http|protocol)|faraday|httparty|rest-client|http|httpx|httpclient|excon|typhoeus|ethon|curb|async|io-|protocol-|connection_pool|retriable|multipart-post|aws-|grpc\z|gapic-|google-protobuf|concurrent-ruby|down\z|openssl|resolv|timeout)/.freeze
  # What comes with Ruby.
  _netbridge_require('rbconfig') unless defined?(::RbConfig)
  RUBY = %w[rubylibprefix bindir].map { |name| "#{RbConfig::CONFIG[name]}/".freeze }.freeze
  LOADS = %w[require require_relative load].freeze
  ABSOLUTE = %r{\A(?:[A-Za-z]:)?[/\\]}.freeze
  # `block (2 levels) in Shop::Api#orders`
  BLOCK = /\A(?:(?:block|rescue|ensure)(?: \(\d+ levels\))? in )+/.freeze

  # Whether Ruby can tell what a fiber is at, and which one runs.
  FIBERS = Fiber.respond_to?(:current) && Fiber.method_defined?(:backtrace_locations)

  class << self
    # The app's lines on the way to a call, the innermost first. Without any, that of a gem.
    def lines
      own, guest = pick(caller_locations(1, MAX_FRAMES))
      # The SDKs of OpenAI and Anthropic send from a fiber of their own. The app is in the one that waits for it.
      seen = []
      while own.empty? && (fiber = AGENT.quiet { waiting(seen) })
        seen << fiber
        own, = pick(fiber.backtrace_locations(0, MAX_FRAMES))
      end
      own.any? ? own : [guest].compact
    end

    private

    # The fiber that waits for the last one of these, or for the current one. Ruby
    # doesn't say which that is. But as long as one has to go on, it may not be
    # thrown away, and so the garbage collector knows.
    def waiting(seen)
      return unless FIBERS && AGENT.state[:main]
      _netbridge_require('objspace.so') unless ObjectSpace.respond_to?(:reachable_objects_from)
      known = ObjectSpace.reachable_objects_from(seen.last || Fiber.current)
      known.find { |one| Fiber === one && one.inspect.end_with?('by resuming)>') && !seen.include?(one) }
    end

    # The lines of the app among those, and the first one of a gem.
    def pick(frames)
      # What each file is, and its full path.
      files = AGENT.state[:files]
      own = []
      guest = nil
      around = nil
      frames.each_with_index do |frame, i|
        # From here on it is about who loaded the file, not who made the call.
        break if own.any? && LOADS.include?(frame.base_label)
        kind, file = files[frame.path] ||= look_at(frame.absolute_path || frame.path)
        number = frame.lineno
        if kind == :gem then guest ||= line(file, number, frame.label.sub(BLOCK, ''))
        elsif kind == :app
          # What is written in C has the line that called it, which is that of the next one.
          following = frames[i + 1]
          next if following && following.lineno == number && following.path == frame.path
          label = frame.label
          name = label.sub(BLOCK, '')
          # In `urls.each { |url| get(url) }` the method shows up twice.
          again = around == [file, name] || own.any? { |one| one[:line] == number && one[:file] == file }
          around = ([file, name] if name != label)
          own << line(file, number, name) unless again
          break if own.size == MAX_LINES
        end
      end
      [own, guest]
    end

    def line(file, number, name)
      line = { file: file, line: number }
      line[:name] = name.delete_prefix('Object#') unless name.start_with?('<')
      line
    end

    def look_at(name)
      file = file_of(name) if name # Ruby's own code can be at the very start of a thread or fiber
      if !file then [:other]
      elsif (gem = file[GEM, 1]) then [gem.match?(CLIENTS) ? :other : :gem, file]
      else [file.start_with?(*RUBY, *programs) ? :other : :app, file]
      end
    end

    # Where gems have theirs: `puma`, `rake`, …
    def programs
      defined?(::Gem) ? ::Gem.path.map { |folder| "#{folder}/bin/" } : []
    rescue StandardError # not in a Ractor
      []
    end

    # Rack evaluates config.ru under the name that it was given. What has no file
    # is called `(eval)`, `-e` or `<internal:kernel>`.
    def file_of(name)
      return name if name.match?(ABSOLUTE)
      [START, Dir.pwd].map { |folder| File.expand_path(name, folder) }.find { |path| File.file?(path) }
    end
  end
end
