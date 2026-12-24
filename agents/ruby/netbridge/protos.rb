# frozen_string_literal: true

# What the types of protobuf messages look like. On the wire their fields have
# numbers, and the collector is to show the names.
module Protos
  # The kinds of fields, in the order of FieldDescriptorProto.Type.
  KINDS = %i[
    double float int64 uint64 int32 fixed64 fixed32 bool string group message bytes uint32 enum sfixed32 sfixed64 sint32 sint64
  ].each.with_index(1).to_h.freeze
  REPEATED = 3

  class << self
    # A FileDescriptorProto with that type and all others in it, without those
    # that are known, and the names of these types. Up to version 3 the gem
    # can't return the one that protoc has made.
    def file(type, known)
      names = {}
      parts = []
      entries = {}
      todo = [type]
      while (one = todo.pop)
        next if known.key?(one.name) || names.key?(one.name)
        names[one.name] = true
        if one.respond_to?(:msgclass)
          fields = one.enum_for(:each).to_a
          fields.each { |field| entries[field.subtype.name] = true if map?(one, field) }
          todo.concat(fields.map(&:subtype).compact)
          parts << part(4, message(one, fields, entries.key?(one.name)))
        else
          parts << part(5, enum(one))
        end
      end
      [parts.join, names]
    end

    private

    def message(type, fields, is_entry)
      text = part(1, type.name) + fields.map { |field| part(2, field(field)) }.join
      is_entry ? text + part(7, number(7, 1)) : text
    end

    def field(field)
      text = part(1, field.name) + number(3, field.number) + number(5, KINDS.fetch(field.type))
      text += number(4, REPEATED) if repeated?(field)
      field.subtype ? text + part(6, ".#{field.subtype.name}") : text
    end

    def enum(type)
      part(1, type.name) + type.enum_for(:each).map { |name, value| part(2, part(1, name.to_s) + number(2, value)) }.join
    end

    # Newer versions warn of `label`.
    def repeated?(field)
      field.respond_to?(:repeated?) ? field.repeated? : field.label == :repeated
    end

    # A map is a list of entries, whose type protoc makes up. This is the name it gives them.
    def map?(type, field)
      return false unless field.type == :message && repeated?(field)
      field.subtype.name == "#{type.name}.#{field.name.gsub(/(?:\A|_)([a-z])?/) { $1.to_s.upcase }}Entry"
    end

    # Fields on the wire: a text or a message, and a number.
    def part(id, data)
      varint((id << 3) | 2) + varint(data.bytesize) + data.b
    end

    def number(id, value)
      varint(id << 3) + varint(value)
    end

    def varint(value)
      value &= 0xffff_ffff_ffff_ffff
      bytes = []
      while value > 0x7f
        bytes << ((value & 0x7f) | 0x80)
        value >>= 7
      end
      (bytes << value).pack('C*')
    end
  end
end
