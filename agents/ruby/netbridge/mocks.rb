# frozen_string_literal: true

# Mock rules. The collector has them, and sends a new list whenever they change.
# A call that a rule answers goes to the collector, which knows how to.
module Mocks
  # Headers that name the real backend, or that the collector takes for those of a web page and refuses.
  NOT_FOR_MOCKS = %w[host origin referer connection].freeze

  class << self
    # The first rule that applies to a call.
    def rule_for(method, url)
      method = method.to_s.upcase
      Link.rules.find { |rule| matches?(rule, method, url) }
    end

    # `response` and `fail` keep a call from the real backend, `delay` holds the answer back.
    def action(rule)
      if rule['fail'] then 'fail'
      elsif rule['response'] then 'response'
      else 'delay'
      end
    end

    # In seconds.
    def delay(rule)
      rule['delayMs'].to_f / 1000
    end

    # Whether a rule may keep a call from the backend at `origin`. For some clients the connection comes first, and then the call.
    def expected?(origin)
      start = "#{origin}/".downcase
      Link.rules.any? do |rule|
        next if !rule['enabled'] || action(rule) == 'delay'
        first = rule['url'].downcase[/\A[^*]*/]
        !first.include?('://') || start.start_with?(first) || first.start_with?(start)
      end
    end

    # Where the collector has the answer of a rule.
    def path(rule)
      "/__mock/#{escape(rule['id'])}"
    end

    # The headers of a request for it.
    def headers(headers)
      own = [['host', "127.0.0.1:#{Link::PORT}"], ['connection', 'close'], ['x-netbridge-token', Link::TOKEN]]
      own + headers.reject { |name, _| NOT_FOR_MOCKS.include?(name.downcase) }
    end

    # The header block of such a request.
    def head(rule, method, headers)
      lines = headers(headers).map { |name, value| "#{name}: #{value}\r\n".b }
      "#{method} #{path(rule)} HTTP/1.1\r\n#{lines.join}\r\n".b
    end

    private

    def matches?(rule, method, url)
      return false if !rule['enabled'] || (!rule['method'].empty? && rule['method'] != method)
      pattern = rule['url']
      return url == pattern if rule['exact']
      url = url.downcase
      # `*` is for anything, so that what is between two of them can be looked for from left to right.
      first, *others = pattern.downcase.split('*', -1)
      return url.include?(first || '') if others.empty?
      return false unless url.start_with?(first)
      last = others.pop
      at = first.size
      others.each do |part|
        at = url.index(part, at) or return false
        at += part.size
      end
      url.size - at >= last.size && url.end_with?(last)
    end

    def escape(text)
      text.b.gsub(/[^\w.~-]/n) { |byte| format('%%%02X', byte.ord) }
    end
  end
end
