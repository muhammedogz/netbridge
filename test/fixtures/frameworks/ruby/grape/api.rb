require 'faraday'
require 'grape'
require 'net/http'

ORIGIN = ENV.fetch('ORIGIN')

class API < Grape::API
  format :json

  get :checkout do
    first = Net::HTTP.get(URI("#{ORIGIN}/json?call=first")) # first
    second = Thread.new { Faraday.get("#{ORIGIN}/json?call=second").body } # second
    header 'X-App', 'shop'
    { first: JSON.parse(first), second: JSON.parse(second.value) }
  end
end
