# frozen_string_literal: true

# An app for servers that are started by a command of their own. It makes a call
# for each request.
require 'net/http'

backend = ->(path) { Net::HTTP.get(URI("#{ENV.fetch('ORIGIN')}#{path}")) }
# A body that makes its call while the server reads it.
later = Struct.new(:path) { define_method(:each) { |&block| block.call(backend[path]) } }

run(lambda do |env|
  case env['PATH_INFO']
  when '/now' then [200, { 'content-type' => 'text/plain' }, [backend['/json']]]
  when '/later' then [200, { 'content-type' => 'text/plain' }, later.new('/terse')]
  when '/error' then raise backend['/gzip']
  else [404, {}, []]
  end
end)
