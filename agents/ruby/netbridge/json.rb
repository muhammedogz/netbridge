# frozen_string_literal: true

# JSON, as far as messages and mock rules need it. The library for it is a gem,
# and there can only be one version of a gem in a process.
module Json
  UTF_8 = Encoding::UTF_8
  LATIN_1 = Encoding::ISO_8859_1
  SPECIAL = /["\\\x00-\x1f]/.freeze
  ESCAPES = { '"' => '\"', '\\' => '\\\\', "\n" => '\n', "\r" => '\r', "\t" => '\t' }.freeze

  class << self
    def write(value)
      case value
      when String then string(value)
      when Array then "[#{value.map { |one| write(one) }.join(',')}]"
      when Hash then "{#{value.map { |name, one| "#{string(name.to_s)}:#{write(one)}" }.join(',')}}"
      when nil then 'null'
      else value.to_s
      end
    end

    # A text whatever it is made of. Bytes that nobody knows the encoding of are one character each, as in headers.
    def text(value)
      value = value.to_s
      value = String.new(value) unless value.instance_of?(String)
      return value if value.ascii_only? || (value.encoding == UTF_8 && value.valid_encoding?)
      value = value.dup.force_encoding(LATIN_1) if value.encoding == Encoding::BINARY || !value.valid_encoding?
      value.encode(UTF_8, invalid: :replace, undef: :replace)
    end

    def read(line)
      Reader.new(line).value
    end

    private

    def string(value)
      value = text(value)
      value = value.gsub(SPECIAL) { |char| ESCAPES[char] || format('\u%04x', char.ord) } if value.match?(SPECIAL)
      "\"#{value}\""
    end
  end

  # Goes through a text once, from the left to the right.
  class Reader
    WORDS = { 'true' => true, 'false' => false, 'null' => nil }.freeze
    CHARS = { 'b' => "\b", 'f' => "\f", 'n' => "\n", 'r' => "\r", 't' => "\t" }.freeze
    ESCAPE = /\\(?:u([dD][89abAB]\h\h)\\u([dD][c-fC-F]\h\h)|u(\h{4})|(.))/m.freeze

    def initialize(text)
      @text = text.b
      @at = 0
    end

    def value
      case peek
      when '{' then object
      when '[' then array
      when '"' then string
      else
        word = take(/\G[^\s,\]}]+/)
        WORDS.fetch(word) { word.match?(/[.eE]/) ? Float(word) : Integer(word, 10) }
      end
    end

    private

    # The next character that is none between two values.
    def peek
      @at = @text.index(/\S/, @at) or raise ArgumentError, 'the text ends too early'
      @text[@at]
    end

    def take(pattern)
      found = @text.match(pattern, @at) or raise ArgumentError, "not expected at #{@at}"
      @at = found.end(0)
      found[0]
    end

    # Calls the block for each of what is between two brackets.
    def each_until(last)
      @at += 1
      while peek != last
        yield
        @at += 1 if peek == ','
      end
      @at += 1
    end

    def array
      all = []
      each_until(']') { all << value }
      all
    end

    def object
      all = {}
      each_until('}') do
        peek
        name = string
        peek
        take(/\G:/)
        all[name] = value
      end
      all
    end

    def string
      plain = take(/\G"(?:[^"\\]|\\.)*"/m)[1..-2].force_encoding(UTF_8)
      return plain unless plain.include?('\\')
      plain.gsub(ESCAPE) do
        high, low, code, char = $1, $2, $3, $4
        if high then [0x10000 + ((high.hex - 0xd800) << 10) + low.hex - 0xdc00].pack('U')
        elsif code then [code.hex].pack('U')
        else CHARS.fetch(char, char)
        end
      end
    end
  end
end
