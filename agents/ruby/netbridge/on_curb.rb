# frozen_string_literal: true

# Curb, which is written in C. An easy handle has the options of a request, and
# gets the response. A multi handle performs, also for one that is alone.
module OnCurb
  # What libcurl tells of, by the number that it has for that, and what it puts
  # in front of it if it shows it by itself.
  KINDS = [nil, :header_in, :header_out, :data_in, :data_out].freeze
  SIGNS = ['* ', '< ', '> '].freeze
  # The codes for a request that the app has stopped, and for one that took too long.
  STOPPED = [23, 42].freeze
  TIMED_OUT = 28
  # What the app may be told at the end, besides that it is there.
  ENDS = %i[on_success on_redirect on_missing on_failure].freeze

  # Options that libcurl has right from when the app sets them.
  NOTED = %w[CUSTOMREQUEST NOBODY HTTP_VERSION UNIX_SOCKET_PATH REQUEST_TARGET PROTOCOLS PROTOCOLS_STR STDERR].freeze
  # Those that would lead a request to somewhere else than its URL, and what has them not do so.
  WAYS = { 'HTTP_VERSION' => 2, 'UNIX_SOCKET_PATH' => nil, 'REQUEST_TARGET' => nil, 'PROTOCOLS' => 3, 'PROTOCOLS_STR' => 'http,https' }.freeze
  # The same of options that it gets when the request is added.
  LATER_WAYS = { proxy_url: '', interface: nil, local_port: nil, connect_to: nil }.freeze
  # Those of newer versions that keep a request from going to this machine.
  LIMITS = %i[allowed_hosts allowed_cidrs network_policy].freeze

  # Seconds after which a multi handle that has something left to do is taken for one that nobody needs.
  REST = 60

  # A request under way. `debug` and `complete` are what the app has in the place
  # of `listener` and `ender`. `removed`: whether it is out of the multi handle.
  # `back`: the options to set again.
  Entry = Struct.new(:multi, :easy, :transfer, :limit, :listener, :debug, :ender, :complete, :removed, :back)
  # The requests of a multi handle, and since when it rests.
  Work = Struct.new(:entries, :busy, :since)

  class << self
    def patch(_)
      return unless defined?(::Curl::Easy) && defined?(::Curl::Multi)
      easy, multi = ::Curl::Easy, ::Curl::Multi
      parts = {
        easy => %i[http http_post http_put put_data= setopt reset last_result last_effective_url redirect_url perform],
        multi => %i[add remove perform _close],
      }
      return unless parts.all? { |owner, names| Patch.possible?(owner, *names) }
      parts.each { |owner, names| Patch.keep(owner, *names) }
      const_set(:NUMBERS, NOTED.map { |name| [number(name), name] }.to_h.freeze)
      patch_verbs(easy)
      patch_easy(easy)
      patch_multi(multi)
    end

    # The number of an option. Not all versions have all of them.
    def number(name)
      ::Curl.const_defined?("CURLOPT_#{name}") ? ::Curl.const_get("CURLOPT_#{name}") : name
    end

    # -----------------------------------------------------------------------
    # The options of a request
    # -----------------------------------------------------------------------

    def note(easy, option, value)
      name = NUMBERS[option] or return
      easy.instance_variable_set(:@_netbridge_options, options_of(easy).merge(name => value))
    end

    def forget(easy)
      %i[@_netbridge_options @_netbridge_url @_netbridge_late].each { |name| easy.instance_variable_set(name, nil) }
    end

    # What the block sends has this method.
    def as(easy, verb)
      AGENT.quiet { easy.instance_variable_set(:@_netbridge_verb, verb.to_s) }
      yield
    ensure
      AGENT.quiet do
        easy.instance_variable_set(:@_netbridge_verb, nil)
        note(easy, number('CUSTOMREQUEST'), nil)
      end
    end

    # With a scheduler another fiber sends the request.
    def from_here(easy)
      return unless ::Curl.respond_to?(:scheduler_active?, true) && ::Curl.__send__(:scheduler_active?)
      easy.instance_variable_set(:@_netbridge_from, Transfer.here)
    end

    # What we have of a handle under this name.
    def of(easy, name)
      easy.instance_variable_get(name) if easy.instance_variable_defined?(name)
    end

    # -----------------------------------------------------------------------
    # A request
    # -----------------------------------------------------------------------

    # Of one that is about to be added.
    def begin(multi, easy)
      from = of(easy, :@_netbridge_from)
      easy.instance_variable_set(:@_netbridge_from, nil)
      tidy
      return if multi.requests[easy.object_id]
      url = Transfer.shown(easy.url.to_s)
      return if url.nil? || Link.own?(url)
      unix = options_of(easy)['UNIX_SOCKET_PATH']
      url = url.sub(/\A[^:]+:\/\/[^\/?]*/) { "http://unix:#{unix}:" } if unix
      forget_last(easy)
      transfer = Transfer.new(verb_of(easy), url, from) { easy.__send__(:_netbridge_last_effective_url) }
      entry = Entry.new(multi, easy, transfer, limit(easy))
      divert(entry, url) if transfer.diverted?
      listen(entry)
      (works[multi] ||= Work.new([])).entries << entry
      entry
    end

    # It is in there. What libcurl has got by now can be as the app wants it to be.
    def added(entry)
      restore(entry, :later)
    end

    # What libcurl says of a request. The app may want to hear it too, or to have it shown.
    def heard(entry, type, data)
      entry.transfer.heard(KINDS[type], data, entry.limit)
      if entry.debug then entry.debug.call(type, data)
      elsif SIGNS[type] then AGENT.quiet { show(entry.easy, SIGNS[type] + data) }
      end
    end

    # libcurl is done with it.
    def over(entry)
      easy, transfer = entry.easy, entry.transfer
      code = easy.__send__(:_netbridge_last_result)
      if transfer.late?
        easy.instance_variable_set(:@_netbridge_late, true)
        transfer.failed(error(easy, TIMED_OUT))
        have_failed(easy)
      elsif code.zero? then transfer.finished
      elsif STOPPED.include?(code) then transfer.dropped
      else transfer.failed(error(easy, code))
      end
      leave(entry)
    end

    # Puts everything back that is not from the app.
    def leave(entry)
      easy = entry.easy
      give_back(easy, :on_debug, entry.listener, entry.debug)
      give_back(easy, :on_complete, entry.ender, entry.complete)
      restore(entry, :later)
      restore(entry, :now)
      work = works[entry.multi] or return
      work.entries.reject! { |one| one.equal?(entry) }
      works.delete(entry.multi) if work.entries.empty?
    end

    # -----------------------------------------------------------------------
    # A multi handle
    # -----------------------------------------------------------------------

    # A timeout can't strike while libcurl has called Ruby, but whenever it waits.
    # With a scheduler other fibers get their turn then, and must not have that.
    def in_libcurl(&block)
      scheduler = Fiber.respond_to?(:current_scheduler) ? Fiber.current_scheduler : Fiber.respond_to?(:scheduler) && Fiber.scheduler
      scheduler ? yield : Thread.handle_interrupt(Transfer::LATER, &block)
    end

    def busy(multi)
      work = works[multi]
      work.busy = true if work
    end

    # It returns to the app, or raises an error because of `reason`.
    def rest(multi, done, reason)
      work = works[multi] or return
      work.busy = false
      work.since = AGENT.now
      work.entries.dup.each do |entry|
        entry.transfer.failed(reason) unless done
        drop(entry) if entry.removed
      end
      # The process may be about to end.
      give_up(multi) if Thread.current.status == 'aborting'
    end

    # Either libcurl is done with a request, which comes next, or the app has no more use for it.
    def removed(multi, easy)
      work = works[multi] or return
      entry = work.entries.find { |one| one.easy.equal?(easy) } or return
      work.busy ? entry.removed = true : drop(entry)
    end

    # The handle is closed.
    def closed(multi)
      works[multi]&.entries&.dup&.each { |entry| drop(entry) }
    end

    # The process ends. Ruby frees the handles then, and libcurl would tell what it does.
    def close
      works.to_a.each { |multi, work| give_up(multi) unless work.busy }
    end

    private

    # Multi handles with requests that aren't over. Those have to be out of there
    # before the garbage collector frees it: libcurl tells us when it closes their
    # connections, and nothing in Ruby may be called at that time.
    def works
      AGENT.state[:curb] ||= {}.compare_by_identity
    end

    def tidy
      now = AGENT.now
      works.to_a.each { |multi, work| give_up(multi) if !work.busy && work.since && now - work.since > REST }
    end

    def give_up(multi)
      works[multi].entries.dup.each do |entry|
        begin
          multi.__send__(:_netbridge_remove, entry.easy)
        rescue ::Curl::Err::CurlError # an error of the app went through libcurl, which does nothing with it since
        end
        drop(entry)
      end
    end

    def drop(entry)
      entry.transfer.dropped
      leave(entry)
    end

    def options_of(easy)
      of(easy, :@_netbridge_options) || {}
    end

    def forget_last(easy)
      easy.instance_variable_set(:@_netbridge_url, nil)
      easy.instance_variable_set(:@_netbridge_late, nil)
    end

    def verb_of(easy)
      options = options_of(easy)
      of(easy, :@_netbridge_verb) || options['CUSTOMREQUEST']&.to_s ||
        (if options['NOBODY'] then 'HEAD'
         elsif options[:put] then 'PUT'
         else easy.post_body ? 'POST' : 'GET'
         end)
    end

    def limit(easy)
      [easy.timeout&.to_f, easy.timeout_ms&.to_f&./(1000)].compact.select(&:positive?).min
    end

    def error(easy, code)
      kind, text = ::Curl::Easy.error(code)
      more = easy.last_error if easy.respond_to?(:last_error)
      kind.new([text, more].compact.reject(&:empty?).join(': '))
    end

    def listen(entry)
      easy = entry.easy
      entry.listener = proc { |type, data| OnCurb.heard(entry, type, data) }
      entry.ender = proc do |*args|
        AGENT.quiet { OnCurb.over(entry) }
        entry.complete&.call(*args)
      end
      # Older versions don't keep it from the garbage collector while libcurl has it.
      easy.instance_variable_set(:@_netbridge_listener, entry.listener)
      entry.debug = easy.on_debug(&entry.listener)
      entry.complete = easy.on_complete(&entry.ender)
    end

    # Unless the app has put something else there.
    def give_back(easy, name, ours, plain)
      now = easy.__send__(name, &plain)
      easy.__send__(name, &now) unless now.equal?(ours)
    end

    def show(easy, text)
      return unless easy.verbose?
      io = options_of(easy)['STDERR']
      return IO.for_fd(2, 'w', autoclose: false).syswrite(text) unless io
      io.write(text)
      io.flush
    end

    # The app is told that it took too long, whatever has come after all.
    def have_failed(easy)
      plain = ENDS.map { |name| [name, easy.__send__(name)] }.to_h
      told = proc do |*|
        plain.each { |name, block| easy.__send__(name, &block) }
        plain[:on_failure]&.call(easy, ::Curl::Easy.error(TIMED_OUT))
      end
      ENDS.each { |name| easy.__send__(name, &told) }
    end

    # Has a request go to the collector, or to where nobody is.
    def divert(entry, url)
      easy, transfer = entry.easy, entry.transfer
      return transfer.without_rule unless free?(easy) && (transfer.refused? || Link.there?)
      entry.back = { now: {}, later: {} }
      begin
        detour(easy, entry.back, Transfer.detour(transfer))
        easy.instance_variable_set(:@_netbridge_url, url)
      rescue TypeError # an old version that can't take an option back
        restore(entry, :later)
        restore(entry, :now)
        transfer.without_rule
      end
    end

    def detour(easy, back, url)
      options = options_of(easy)
      options = options.merge('HTTP_VERSION' => easy.http_version) if easy.respond_to?(:http_version)
      WAYS.each do |name, value|
        next unless options[name]
        back[:now][number(name)] = options[name]
        easy.__send__(:_netbridge_setopt, number(name), value)
      end
      { url: url, follow_location: false }.merge(LATER_WAYS).each do |name, value|
        reader = name == :follow_location ? :follow_location? : name
        next unless easy.respond_to?(reader)
        back[:later][name] = easy.__send__(reader)
        easy.__send__(:"#{name}=", value)
      end
    end

    def restore(entry, time)
      return unless entry.back
      options, entry.back[time] = entry.back[time], {}
      options.each do |name, value|
        time == :now ? entry.easy.__send__(:_netbridge_setopt, name, value) : entry.easy.__send__(:"#{name}=", value)
      end
    end

    def free?(easy)
      return false if ::Curl.respond_to?(:safety_active_for?, true) && ::Curl.__send__(:safety_active_for?, easy)
      LIMITS.all? { |name| !easy.respond_to?(name) || [nil, :none, []].include?(easy.__send__(name)) }
    end

    def patch_verbs(easy)
      { http: 'args.first', http_post: '"POST"', http_put: '"PUT"', http_patch: '"PATCH"' }.each do |name, verb|
        next unless Patch.kept?(easy, name) || Patch.possible?(easy, name)
        Patch.keep(easy, name) unless Patch.kept?(easy, name)
        easy.class_eval("def #{name}(*args) OnCurb.as(self, #{verb}) { _netbridge_#{name}(*args) } end", '<internal:netbridge/on_curb.rb>', __LINE__)
      end
    end

    def patch_easy(easy)
      easy.class_eval do
        def perform
          AGENT.quiet { OnCurb.from_here(self) }
          _netbridge_perform
        end

        def setopt(option, value)
          result = _netbridge_setopt(option, value)
          AGENT.quiet { OnCurb.note(self, option, value) }
          result
        end

        def put_data=(data)
          __send__(:_netbridge_put_data=, data)
          AGENT.quiet { OnCurb.note(self, :put, data) }
        end

        def reset
          result = _netbridge_reset
          AGENT.quiet { OnCurb.forget(self) }
          result
        end

        def last_result
          AGENT.quiet { OnCurb.of(self, :@_netbridge_late) } ? TIMED_OUT : _netbridge_last_result
        end

        def last_effective_url
          AGENT.quiet { OnCurb.of(self, :@_netbridge_url) } || _netbridge_last_effective_url
        end

        def redirect_url
          url = _netbridge_redirect_url
          real = AGENT.quiet { OnCurb.of(self, :@_netbridge_url) } if url
          real ? Transfer.back(url, real) : url
        end
      end
    end

    def patch_multi(multi)
      multi.class_eval do
        def add(easy)
          # A timeout that was held back strikes right after this.
          entry = nil
          AGENT.quiet { entry = OnCurb.begin(self, easy) }
          return _netbridge_add(easy) unless entry
          Watch.refused(entry.transfer.rule) if entry.transfer.refused?
          added = false
          result = _netbridge_add(easy)
          added = true
          result
        ensure
          if entry && added then AGENT.quiet { OnCurb.added(entry) }
          elsif entry
            entry.transfer.failed(AGENT.reason)
            AGENT.quiet { OnCurb.leave(entry) }
          end
        end

        def remove(easy)
          _netbridge_remove(easy)
        ensure
          AGENT.quiet { OnCurb.removed(self, easy) }
        end

        def perform(*args, &block)
          done = false
          AGENT.quiet { OnCurb.busy(self) }
          result = OnCurb.in_libcurl { _netbridge_perform(*args, &block) }
          done = true
          result
        ensure
          reason = AGENT.reason
          AGENT.quiet { OnCurb.rest(self, done, reason) }
        end

        def _close
          _netbridge__close
        ensure
          AGENT.quiet { OnCurb.closed(self) }
        end
      end
    end
  end
end
