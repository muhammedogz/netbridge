require 'faraday'
require 'json'
require 'net/http'
require 'sinatra'

ORIGIN = ENV.fetch('ORIGIN')

get '/checkout' do
  first = Net::HTTP.get(URI("#{ORIGIN}/json?call=first")) # first
  second = Thread.new { Faraday.get("#{ORIGIN}/json?call=second").body } # second
  headers 'X-App' => 'shop'
  content_type :json
  { first: JSON.parse(first), second: JSON.parse(second.value) }.to_json
end
