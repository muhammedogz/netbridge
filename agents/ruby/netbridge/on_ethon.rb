# frozen_string_literal: true

# ethon, which Typhoeus is built on. An easy handle has the options of a request,
# and gets the response. It performs by itself, or a multi handle has many of them
# do so at the same time.
module OnEthon
  # What there is to know while libcurl is at work. Each fiber has its own.
  NOW = :netbridge_curl
  # `alone`: whether libcurl returns only when all is done, so that a timeout has to stop it.
  # `raised`: the error that a callback of the app has raised. The library ffi
  # has it until the next callback, and there are more of those than without us.
  # `late`: whether time is up for the request whose callback is next, and
  # `stopped` that it has been told so.
  Now = Struct.new(:alone, :raised, :late, :stopped)

  # The transfers under way, by the address of their handle. `plain`: the
  # function that the app wants to hear from libcurl as well, `limit`: the seconds
  # after which libcurl gives up.
  UNDER_WAY = {}
  Entry = Struct.new(:transfer, :plain, :limit)
  # What libcurl tells of what it does. The one of an easy handle may be gone by
  # the time that libcurl closes the last connections, which it tells as well.
  LISTENER = proc { |*args| OnEthon.heard(*args) }

  # Options that tell which method a request has.
  BODIES = %i[post httppost mimepost postfields copypostfields].freeze
  # Those that would lead a request to somewhere else than its URL, and what has them not do so.
  WAYS = {
    port: 0, unix_socket_path: nil, abstract_unix_socket: nil, connect_to: nil, interface: nil, localport: 0,
    request_target: nil, http_version: :httpv1_1, protocols: %i[http https], protocols_str: 'http,https', followlocation: false,
  }.freeze
  NOTED = (%i[verbose customrequest nobody upload proxy timeout timeout_ms] + BODIES + WAYS.keys).freeze
  CALLBACKS = %i[writefunction headerfunction readfunction progressfunction xferinfofunction].freeze

  class << self
    def patch(ending)
      return patch_hydra if ending.include?('typhoeus')
      return unless defined?(::Ethon::Easy) && defined?(::Ethon::Multi) && defined?(::Ethon::Curl)
      easy, multi, curl = ::Ethon::Easy, ::Ethon::Multi, ::Ethon::Curl.singleton_class
      parts = {
        easy => %i[perform complete reset return_code= http_request effective_url redirect_url],
        multi => %i[perform add delete],
        curl => %i[easy_perform multi_perform set_option],
      }
      return unless parts.all? { |owner, names| Patch.possible?(owner, *names) }
      parts.each { |owner, names| Patch.keep(owner, *names) }
      patch_easy(easy)
      patch_options(easy)
      patch_multi(multi)
      patch_curl(curl)
    end

    # Of a request that is about to be sent.
    def begin(easy)
      from = easy.instance_variable_get(:@_netbridge_from) if easy.instance_variable_defined?(:@_netbridge_from)
      %i[@_netbridge_from @_netbridge_transfer @_netbridge_url].each { |name| easy.instance_variable_set(name, nil) }
      address = easy.url || easy.__send__(:_netbridge_effective_url)
      url = Transfer.shown(address) if address && !address.empty?
      return if url.nil? || Link.own?(url)
      options = options_of(easy)
      url = url.sub(/\A[^:]+:\/\/[^\/?]*/) { "http://unix:#{options[:unix_socket_path]}:" } if options[:unix_socket_path]
      transfer = transfer_at(easy.handle.address, verb_of(options), url, from)
      divert(easy, transfer, url) if transfer.diverted?
      UNDER_WAY.delete_if { |_, entry| entry.transfer.over? } if UNDER_WAY.size > 100
      UNDER_WAY[easy.handle.address] = Entry.new(transfer, options[:verbose] && own_listener(easy), limit(options))
      set(easy, :debugfunction, LISTENER)
      set(easy, :verbose, true)
      easy.instance_variable_set(:@_netbridge_transfer, transfer)
    end

    # That of the request it is at, if there is one.
    def transfer_of(easy)
      transfer = easy.instance_variable_get(:@_netbridge_transfer) if easy.instance_variable_defined?(:@_netbridge_transfer)
      transfer unless transfer&.over?
    end

    def note(easy, option, value)
      easy.instance_variable_set(:@_netbridge_options, options_of(easy).merge(option => value))
    end

    def forget(easy)
      easy.instance_variable_set(:@_netbridge_options, nil)
      easy.instance_variable_set(:@_netbridge_url, nil)
    end

    # The URL that a request was for, if a rule has sent it elsewhere.
    def url_of(easy)
      easy.instance_variable_get(:@_netbridge_url) if easy.instance_variable_defined?(:@_netbridge_url)
    end

    def heard(handle, kind, data, size, more)
      entry = UNDER_WAY[handle.address] or return 0
      AGENT.quiet do
        entry.transfer.heard(kind, kind == :text ? nil : data.read_string(size), entry.limit)
        Thread.current[NOW]&.late = true if entry.transfer.late?
      end
      entry.plain ? guarded(entry.plain, false).call(handle, kind, data, size, more) : 0
    end

    # The end of a request, by the code that libcurl has for it.
    def over(easy, code)
      transfer = transfer_of(easy) or return
      error = easy.instance_variable_get(:@callback_error) if easy.instance_variable_defined?(:@callback_error)
      if error then transfer.failed(error)
      elsif code == :ok then transfer.finished
      elsif %i[write_error aborted_by_callback].include?(code) then transfer.dropped
      else transfer.failed("#{code}: #{::Ethon::Curl.easy_strerror(code)}")
      end
    ensure
      leave(easy) if transfer
    end

    # Puts the options back that are not from the app.
    def leave(easy)
      back = easy.instance_variable_get(:@_netbridge_back) if easy.instance_variable_defined?(:@_netbridge_back)
      easy.instance_variable_set(:@_netbridge_back, nil)
      UNDER_WAY.delete(easy.handle.address)
      set(easy, :verbose, options_of(easy)[:verbose] ? true : false)
      set(easy, :debugfunction, own_listener(easy))
      back&.each { |option, value| set(easy, option, value) }
    end

    # A callback of the app. What it raises comes out of libcurl, as it does without us.
    # `stops`: whether the request is over if it returns 0. libcurl doesn't keep
    # it from the garbage collector, but whoever has the callback of the app does.
    def guarded(plain, stops = true)
      return plain.instance_variable_get(:@_netbridge_guarded) if plain.instance_variable_defined?(:@_netbridge_guarded)
      guard = proc do |*args|
        now = Thread.current[NOW] || Now.new
        begin
          now.raised = nil
          next 0 if stops && (now.late || (now.alone && Thread.pending_interrupt?)) && stop(now)
          plain.call(*args)
        rescue Exception => error # rubocop:disable Lint/RescueException
          now.raised = error
          0
        end
      end
      plain.instance_variable_set(:@_netbridge_guarded, guard)
      guard
    end

    # The block calls libcurl.
    def in_libcurl(alone)
      outer = Thread.current[NOW]
      # If one is waiting already, it is the app that holds it back.
      now = Thread.current[NOW] = Now.new(alone && !Thread.pending_interrupt?)
      code = Thread.handle_interrupt(Transfer::LATER) { yield }
      raise now.raised if now.raised
      now.stopped ? in_time(code) : code
    ensure
      Thread.current[NOW] = outer
    end

    # The code for a request that took too long because of a rule. For libcurl it is one that the app has stopped.
    def in_time(code)
      code == :write_error ? :operation_timedout : code
    end

    private

    def stop(now)
      now.stopped = now.late
      now.late = false
      true
    end

    def options_of(easy)
      (easy.instance_variable_get(:@_netbridge_options) if easy.instance_variable_defined?(:@_netbridge_options)) || {}
    end

    def verb_of(options)
      if options[:customrequest] then options[:customrequest].to_s
      elsif options[:nobody] then 'HEAD'
      elsif options[:verb] then options[:verb].to_s
      elsif options[:upload] then 'PUT'
      else BODIES.any? { |name| options[name] } ? 'POST' : 'GET'
      end
    end

    # The function that libcurl has without us.
    def own_listener(easy)
      options_of(easy)[:debugfunction] || easy.debug_callback
    end

    # It must not know the object of the app, which would never be thrown away then.
    def transfer_at(address, verb, url, from)
      Transfer.new(verb, url, from) { ::Ethon::Curl.get_info_string(:effective_url, ::FFI::Pointer.new(address)) }
    end

    def limit(options)
      times = [options[:timeout]&.to_f, options[:timeout_ms]&.to_f&./(1000)]
      times.compact.select(&:positive?).min
    end

    def set(easy, option, value)
      ::Ethon::Curl.set_option(option, value, easy.handle)
    end

    # Has a request go to the collector, or to where nobody is.
    def divert(easy, transfer, url)
      return transfer.without_rule unless transfer.refused? || Link.there?
      options = options_of(easy)
      detour = WAYS.select { |name, _| options.key?(name) }.merge(url: Transfer.detour(transfer), proxy: '')
      easy.instance_variable_set(:@_netbridge_back, detour.keys.map { |name| [name, name == :url ? easy.url : options[name]] })
      easy.instance_variable_set(:@_netbridge_url, url)
      detour.each { |name, value| set(easy, name, value) }
    end

    def patch_easy(easy)
      easy.class_eval do
        def perform
          # A timeout that was held back strikes right after this.
          transfer = nil
          AGENT.quiet { transfer = OnEthon.begin(self) }
          return _netbridge_perform unless transfer
          transfer.during do
            Watch.refused(transfer.rule) if transfer.refused?
            _netbridge_perform
          end
        ensure
          AGENT.quiet { OnEthon.leave(self) } if transfer
        end

        # The callbacks of the app for that may send the next request with it.
        def complete
          AGENT.quiet { OnEthon.over(self, return_code) }
          _netbridge_complete
        end

        # A multi handle has found out how it ended.
        def return_code=(code)
          code = OnEthon.in_time(code) if AGENT.quiet { OnEthon.transfer_of(self)&.late? }
          __send__(:_netbridge_return_code=, code)
          AGENT.quiet { OnEthon.over(self, code) } if code
        end

        def reset
          result = _netbridge_reset
          AGENT.quiet { OnEthon.forget(self) }
          result
        end

        def http_request(url, action, *args)
          AGENT.quiet { OnEthon.note(self, :verb, action) }
          _netbridge_http_request(url, action, *args)
        end

        def effective_url
          AGENT.quiet { OnEthon.url_of(self) } || _netbridge_effective_url
        end

        def redirect_url
          url = _netbridge_redirect_url
          real = AGENT.quiet { OnEthon.url_of(self) } if url
          real ? Transfer.back(url, real) : url
        end
      end
    end

    # Has each of these options noted when the app sets it.
    def patch_options(easy)
      NOTED.each do |name|
        next unless Patch.possible?(easy, :"#{name}=")
        Patch.keep(easy, :"#{name}=")
        easy.class_eval("def #{name}=(value) result = __send__(:'_netbridge_#{name}=', value); AGENT.quiet { OnEthon.note(self, :#{name}, value) }; result end", '<internal:netbridge/on_ethon.rb>', __LINE__)
      end
      # In older versions that takes the place of the one that ethon has.
      return if easy.private_method_defined?(:install_callbacks) || !Patch.possible?(easy, :debugfunction)
      Patch.keep(easy, :debugfunction)
      easy.class_eval do
        def debugfunction(&block)
          result = _netbridge_debugfunction(&block)
          AGENT.quiet { OnEthon.note(self, :debugfunction, block) }
          result
        end
      end
    end

    # Typhoeus keeps requests in a queue until the app has a hydra send all of
    # them. The line that says so is the same for each, so ours is where it was queued.
    def patch_hydra
      return unless defined?(::Typhoeus::Hydra) && defined?(::Typhoeus::EasyFactory)
      hydra, factory = ::Typhoeus::Hydra, ::Typhoeus::EasyFactory
      return unless Patch.possible?(hydra, :queue, :queue_front) && Patch.possible?(factory, :get, :request)
      Patch.keep(hydra, :queue, :queue_front)
      Patch.keep(factory, :get)
      hydra.class_eval do
        def queue(request)
          AGENT.quiet { request.instance_variable_set(:@_netbridge_from, Transfer.here) }
          _netbridge_queue(request)
        end

        def queue_front(request)
          AGENT.quiet { request.instance_variable_set(:@_netbridge_from, Transfer.here) }
          _netbridge_queue_front(request)
        end
      end
      factory.class_eval do
        def get
          easy = _netbridge_get
          AGENT.quiet { easy.instance_variable_set(:@_netbridge_from, request.instance_variable_get(:@_netbridge_from)) if request.instance_variable_defined?(:@_netbridge_from) }
          easy
        end
      end
    end

    def patch_multi(multi)
      multi.class_eval do
        def add(easy)
          transfer = nil
          # Unless it is in there already.
          AGENT.quiet { transfer = OnEthon.begin(easy) unless OnEthon.transfer_of(easy) }
          return _netbridge_add(easy) unless transfer
          Watch.refused(transfer.rule) if transfer.refused?
          (@_netbridge_transfers ||= []).reject!(&:over?)
          @_netbridge_transfers << transfer
          added = false
          result = _netbridge_add(easy)
          added = true
          result
        ensure
          if transfer && !added
            transfer.failed(AGENT.reason)
            AGENT.quiet { OnEthon.leave(easy) }
          end
        end

        def delete(easy)
          _netbridge_delete(easy)
        ensure
          # It is over before that, unless the app has no more use for it.
          transfer = AGENT.quiet { OnEthon.transfer_of(easy) }
          if transfer
            transfer.dropped($!)
            AGENT.quiet { OnEthon.leave(easy) }
          end
        end

        def perform
          done = false
          result = _netbridge_perform
          done = true
          result
        ensure
          @_netbridge_transfers&.each { |transfer| transfer.failed(AGENT.reason) } unless done
        end
      end
    end

    def patch_curl(curl)
      curl.class_eval do
        def easy_perform(*args)
          OnEthon.in_libcurl(true) { _netbridge_easy_perform(*args) }
        end

        def multi_perform(*args)
          OnEthon.in_libcurl(false) { _netbridge_multi_perform(*args) }
        end

        def set_option(option, value, *args)
          value = OnEthon.guarded(value, %i[writefunction headerfunction].include?(option)) if value.is_a?(Proc) && !value.frozen? && CALLBACKS.include?(option)
          _netbridge_set_option(option, value, *args)
        end
      end
      return unless Patch.possible?(curl, :multi_socket_action)
      Patch.keep(curl, :multi_socket_action)
      curl.class_eval do
        def multi_socket_action(*args)
          OnEthon.in_libcurl(false) { _netbridge_multi_socket_action(*args) }
        end
      end
    end
  end
end
