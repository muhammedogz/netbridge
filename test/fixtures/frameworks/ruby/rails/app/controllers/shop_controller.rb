require 'faraday'

# Put into the app that `rails new --api` makes.
class ShopController < ApplicationController
  ORIGIN = ENV.fetch('ORIGIN')

  def checkout
    first = Net::HTTP.get(URI("#{ORIGIN}/json?call=first")) # first
    second = Thread.new { stock }
    response.headers['X-App'] = 'shop'
    render json: { first: JSON.parse(first), second: JSON.parse(second.value) }
  end

  private

  def stock
    Faraday.get("#{ORIGIN}/json?call=second").body # second
  end
end
