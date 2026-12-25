# Ruby

```bash
npx netbridge bin/rails server
npx netbridge bin/dev                    # or foreman start, for all that the Procfile runs
npx netbridge --keep-open ruby import.rb
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works from Ruby 2.7 on, and you don't add a gem to your app. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures every call that goes through `Net::HTTP`. open-uri, Faraday, HTTParty, rest-client and net-http-persistent all use it, and so do the gems of AWS, Stripe, OpenAI and Anthropic. excon, httpclient and http.rb have connections of their own, and netbridge captures those too. The same goes for httpx from version 1.4 on and async-http from 0.56 on, over HTTP/2 as well. Typhoeus from 1.4 on and Curb from 0.9.11 on have libcurl do the work. Of their calls you see what libcurl sends, with the headers that it adds and each redirect that it follows. It also captures the calls of the grpc gem from version 1.28 on, which gruf and the Google Cloud clients are built on. See [HTTP/2 and gRPC](grpc.md).

It groups the calls of a server under the request they were made for. Rails, Sinatra and any other Rack app work, under Puma, Unicorn, Pitchfork, Falcon, Thin or WEBrick. The servers of the grpc gem work too. netbridge follows a request into the threads and fibers it starts, and into the thread pools of concurrent-ruby. Active Job uses one of these as long as you haven't set another queue.

A few things don't work, or work differently:

- netbridge gets into Ruby through `RUBYOPT`. When npm or another program on Node sets that variable for your app, netbridge adds its option to the new value. In a Makefile, a Procfile or a shell file it can't, and the list stays empty. Write `RUBYOPT="-W0 $RUBYOPT"` there, or `$$RUBYOPT` in a Makefile.
- foreman gives your app the variables of a `.env` file. If `RUBYOPT` is one of them, set it on the command instead: `RUBYOPT=-W0 netbridge foreman start`.
- If your app has Spring, it runs `bin/rails runner`, `bin/rake` and the like in a process that may have been there before netbridge. Then the list stays empty. Set `DISABLE_SPRING=1` for these.
- `ruby --disable=rubyopt` keeps netbridge out. JRuby and TruffleRuby run without it.
- Calls through Patron, em-http-request and net-http2 don't show up. netbridge names such a client above the list once your app makes a call with it.
- Mock rules don't apply to requests that Curb has limits for, like `allowed_hosts` or its safe mode.
- Calls that a Sidekiq job makes stand on their own, without the request that asked for it. Under Falcon that also goes for those of an `Async` block, up to Ruby 3.1.
- `--overlay` doesn't add its bubble to the pages of a Ruby server.
- Up to Ruby 3.4 a backtrace can have a few more lines, from files named `<internal:netbridge/…>`.

## With your framework

Put `netbridge` in front of the command that starts your app for development. Each of these was tested with the version named here, on Puma.

| Framework | Command |
|---|---|
| Rails 8.1 | `npx netbridge bin/rails server` |
| Sinatra 4.2 | `npx netbridge ruby app.rb` |
| Sinatra 4.2, Grape and other Rack apps | `npx netbridge rackup` |
| Sinatra 4.2 with a restart after each change | `npx netbridge rerun --background 'ruby app.rb'` |

Rails loads changed code itself, and the calls of the new code show up with their new lines. On Ruby 4.0 rerun 0.14 crashes in a terminal without `--background`, with or without netbridge.
