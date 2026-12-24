# frozen_string_literal: true

# Stands for another object. It has the same methods.
class StandIn
  def initialize(object)
    @object = object
  end

  def respond_to_missing?(name, all = false)
    @object.respond_to?(name, all)
  end

  def method_missing(name, *args, &block)
    @object.public_send(name, *args, &block)
  end
  ruby2_keywords(:method_missing)
end
