# frozen_string_literal: true

# HTTP/1.1 as it is on the wire, as far as it is needed to find the bodies.
module Wire
  HEAD = /\A.*?\r?\n\r?\n/mn.freeze
  STATUS = /\AHTTP(?:\/\d+(?:\.\d+)?)?\s+(\d\d\d)(?:[ \t]+([^\r\n]*))?/n.freeze

  class << self
    # Takes the header block out of the front of `data`. Returns nil if it goes on.
    def take_head(data)
      data.slice!(HEAD)
    end

    # The headers in a block, which starts with the line of the request or the status.
    def headers(block)
      pairs = []
      block.split(/\r?\n/n).drop(1).each do |line|
        if line.start_with?(' ', "\t") && pairs.any?
          pairs.last[1] += " #{line.strip}"
        elsif line.include?(':')
          name, value = line.split(':', 2)
          pairs << [name.strip, value.strip]
        end
      end
      pairs
    end

    def chunked?(headers)
      headers.any? { |name, value| name.casecmp?('transfer-encoding') && value.match?(/(?:\A|[^-\w])chunked(?![-\w])/i) }
    end

    # The number of bytes in the body, if the headers have it.
    def length(headers)
      _, value = headers.find { |name, _| name.casecmp?('content-length') }
      value && value[/\d+/]&.to_i
    end
  end

  # Takes the sizes out of a body that comes in chunks.
  class Dechunker
    attr_reader :done

    def initialize
      @line = ''.b
      # Bytes left of this chunk. Nil while a line is read.
      @left = nil
      @trailer = false
      @done = false
    end

    # The part of the body in `data`.
    def feed(data)
      out = []
      at = 0
      while at < data.bytesize && !@done
        if @left && @left > 0
          piece = data.byteslice(at, @left)
          out << piece
          at += piece.bytesize
          @left -= piece.bytesize
          next
        end
        stop = data.index("\n", at)
        unless stop
          @line << data.byteslice(at, data.bytesize)
          break
        end
        line = (@line << data.byteslice(at, stop - at)).strip
        @line = ''.b
        at = stop + 1
        if @left then @left = nil # the end of the line that closes a chunk
        elsif @trailer then @done = line.empty?
        else
          @left = Integer(line[/\A\h+/], 16)
          if @left.zero?
            @left = nil
            @trailer = true
          end
        end
      end
      out.join
    end
  end
end
