# netbridge

[![CI](https://github.com/muhammedogz/netbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/muhammedogz/netbridge/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/netbridge)](https://www.npmjs.com/package/netbridge)

**The network tab your server never had.**

Browser DevTools can't see server-side HTTP. When a Next.js Server Component, a route handler or an Express backend calls an API, that call shows up nowhere. netbridge shows it, bodies included, and you don't touch your code:

```bash
npx netbridge -- next dev
```

```
  netbridge v0.9.0  UI  →  http://localhost:4499
```

![A product page and the seven backend calls it made: three steps that waited for each other, one call made twice from two files, one answered from the cache](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/screenshot.png)

Open the URL. Every call your server makes appears there as it happens, with its headers, bodies, status and timing. netbridge decompresses responses and formats JSON. Each call sits under the page render or API route that made it and names the line of your code it came from. Calls that Next.js answers from its cache are in the list too.

netbridge captures native `fetch`, ky, axios, got, superagent and node-fetch, and also undici's own API (response bodies need undici 7 or later). Calls over [HTTP/2 and gRPC](#http2-and-grpc) are in the list too. Your app can run on Node or on [Bun or Deno](#bun-and-deno). On [Python](#python) netbridge captures requests, httpx, aiohttp, urllib and grpcio, and on [Ruby](#ruby) `Net::HTTP`, excon, httpx, http.rb, httpclient, async-http, Typhoeus, Curb and the grpc gem, with all the gems that are built on them. On [.NET](#net) it captures `HttpClient` and all that uses it, gRPC included. On [Java](#java) it captures `HttpURLConnection`, `java.net.http`, OkHttp, Apache HttpClient and grpc-java, which covers Kotlin and Spring Boot.

## Quick start

```bash
# one-off, no install
npx netbridge -- next dev

# or run it bare and pick from your package.json scripts
npx netbridge
#   netbridge — what should it run?
#     1) pnpm run dev  — next dev
#     2) pnpm run lint — eslint .
#   › command [1]:            ← Enter runs dev; type a number or any command

# or add a script to your project
npm install -D netbridge
npx netbridge init        # adds "dev:netbridge": "netbridge -- <your dev command>"
npm run dev:netbridge
```

Any command that ends up running Node, Bun, Deno, Python, Ruby, .NET or Java works:

```bash
netbridge -- pnpm dev
netbridge -- node server.js
netbridge -- npm run start:dev      # NestJS, Express, anything
netbridge -- bun --hot server.ts
netbridge -- deno task dev
netbridge -- python manage.py runserver
netbridge -- bin/rails server
netbridge -- dotnet watch
netbridge -- ./gradlew bootRun
netbridge -- turbo run dev          # a monorepo, in Turborepo's strict env mode too
netbridge --port 5000 -- next dev   # custom UI port
netbridge --exclude localhost:4318 -- pnpm dev   # hide OpenTelemetry exports in the UI
netbridge --mocks api.mocks.json -- pnpm dev     # load and save mock rules
netbridge --overlay -- next dev     # a netbridge bubble on your app's pages
netbridge --keep-open -- node import.js   # a script: keep the UI up after it ends
```

netbridge covers every Node, Bun, Deno, Python, Ruby, .NET and Java process that the command starts: a server that a watcher restarts, children from `fork()` and `spawn('node')`, the workers of a cluster, and on Node and Bun also worker threads. Their calls all go to one list. If one command starts your Next.js app and the Rails API behind it, you see the calls of both.

netbridge reaches your app through an option in `NODE_OPTIONS`. Your script may set that variable itself, as `NODE_OPTIONS=--inspect next dev` does, and netbridge adds its option to the new value. That works in a script run by npm, pnpm, Yarn, cross-env or another program on Node. On Linux and macOS it also works in a script, a Makefile or a shell file that netbridge starts directly, as in `netbridge -- bun run dev` or `netbridge -- make dev`. It doesn't in one that npm starts, nor under `deno task`, and the list stays empty. There, add to the variable instead of replacing it:

```bash
NODE_OPTIONS="$NODE_OPTIONS --inspect" next dev
```

## The UI

The table lists each call with its method, url, status, time, size and the line of code that made it. The timeline column shows when the call ran within its request: calls that waited for each other step down, parallel ones line up. The list follows new traffic while you're scrolled to the bottom, and stays put when you scroll up.

Click a row to read headers and bodies. JSON is coloured and folds, and every body has a copy and a download button. When `fetch` followed a redirect, the row is tagged `redirected` and the pane lists each hop. `↑` and `↓` (or `k` and `j`) walk the list with the pane following, `/` jumps to the filter box, and `Esc` closes the pane. `?` lists the keys and the filter syntax.

**Filter.** Type words to search urls, methods, statuses, headers, bodies and errors. The chips below the box narrow the list by method, status and source, the `time` boxes by duration. [Filtering](#filtering) has the whole syntax.

**Copy.** Copies the selected call as Markdown, JSON, cURL, `fetch`, Python `requests` or an AI prompt, and a gRPC call as `grpcurl`. It also writes a test double, an MSW handler or a nock scope that answers with the captured status, headers and body.

**Export.** Downloads the session as JSON or as HAR 1.2, which Chrome DevTools and Insomnia open. Chrome shows the line of code in its Initiator column. With a filter on, the menu also offers only the rows shown.

**Hosts.** Adds up calls, failures, p50, p95 and max duration, and bytes received for every backend, busiest first. Click a host to filter the list to it. Replays don't count, nor do calls that a mock rule or a cache answered.

**Mocks** and **AI agent** have sections of their own: [Mocking backends](#mocking-backends) and [For AI agents](#for-ai-agents). The settings menu switches between the grouped and the flat list.

netbridge stops when your command does. An open tab keeps what it has, so you can still read, filter, copy and export. If a script is over before you get to open the UI, add `--keep-open`, and netbridge stays up until you press Ctrl+C.

## Calls per request

netbridge knows which request your server was handling when it made a call. The list shows that request as a header row with its calls below:

```
▾ 3 calls  dashboard   localhost:3000/        200   840 ms
     ×2    user        api.example.com/v1/    200   120 ms   app/layout.tsx:9
     ×2    user        api.example.com/v1/    200   118 ms   dashboard/page.tsx:14
           orders      api.example.com/v1/    200   300 ms   dashboard/page.tsx:15
```

Click the header row and its **Calls** tab draws a waterfall of everything the request called, with the step each call ran in. It counts two things:

- **Sequential steps.** Calls that overlap in time form one step. Five calls in five steps waited for each other, the classic Server Component waterfall. Five calls in one step ran in parallel.
- **Repeated calls**, marked `×2`. The same method, url and body went out more than once for one request, usually because a `cache()` is missing. The tab names the lines that made them. The body counts, so different GraphQL queries to one endpoint are not repeats.

With Next.js the header row also says what the request was: `page` for a full page load, `nav` for a client-side navigation, `prefetch`, `action` for a server action, `api` for a route under `/api/`. A server action shows the function it ran, `saveOrder` rather than `POST /`, with its file in the tooltip. netbridge looks that up in the manifest the dev server writes under `.next`.

The `▸` caret folds a request's calls away. "for GET /dashboard" in a call's detail pane leads back to its request. If you'd rather have one row per call in the order they came, pick **flat list** in the settings menu. The flat list hides inbound requests unless the `inbound` chip is on.

You don't set anything up for this. netbridge follows each request through `await`s, timers and promise chains with `AsyncLocalStorage`, which is also how Next.js does `headers()` and `cookies()`. It works for servers on Node's `http`, `https` and `http2` modules, gRPC servers among them, and for `Bun.serve()` and `Deno.serve()`. A request that calls nothing isn't listed, which keeps static files and HMR pings out. Calls made outside any request, at startup or in a cron job, stand on their own. So do those of a child process or a worker thread that a request started.

Work right after the response, such as Next's `after()` or a log flush, still counts toward the request. A call that starts more than 2 s after the response and after the request's last call doesn't. Without that limit, an OpenTelemetry export would land under whichever request first started its timer.

## Which line made the call

![The list of calls. The last column has the file and line each came from, such as app/layout.js:7](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/source-lines.png)

The **from** column has the file and line in your code that made the call. If every call goes through one helper, that line would be the same on each row, so the list shows the one that called the helper. The detail pane has the way there, up to five lines, with the innermost first:

```
called from   lib/api.ts:6      getJson
              lib/user.ts:7     getUser
              app/page.tsx:12   Page
```

Click a line to copy it as `lib/user.ts:7:17`, which the "go to file" box of VS Code and JetBrains IDEs takes. `from:lib/user.ts` in the filter box finds every call made from that file, `from:getUser` those made in that function. The full path that your editor copies works too, and finds that one file only.

netbridge reads source maps, so you see the lines of your `.ts` and `.tsx` files. That covers `next dev` from Next.js 13 to 16, Vite, tsx, ts-node, esbuild and `tsc`, and packages next to the app in a monorepo. With `tsc` and swc-node, turn on `sourceMap` in the tsconfig. Code that was compiled without a map shows its line in the compiled file.

Under `next start` a call has its line if the build made source maps for your server code. Next.js 16 makes them with Turbopack, its default bundler. For a webpack build, the default in older versions, set `experimental: { serverSourceMaps: true }` in `next.config.js`.

Sometimes your code isn't on the stack when a call is made. A telemetry exporter runs on a timer of its own, so the list names the package. The Stripe and Anthropic SDKs send from a later tick and show up the same way. superagent, got and Connect's client for Node do that too, and their calls have no line. Neither has a request that an undici `Pool` held back until one of its connections was free.

## What the Next.js cache answered

Next.js looks into its cache before it sends a `fetch`. A call it answers from there never leaves your server, and no proxy can show it to you. netbridge lists it in grey, with the response your code was given:

- **cached** means Next.js had the answer. The tooltip and the detail pane say why, such as `revalidate: 60` or `force-cache`.
- **shared** means an equal call of the same render went out, and this one got the same response or the same error.

Neither counts as a repeat or a step. `source:cache` shows only these calls and `-source:cache` hides them.

If you expect a call and it says **cached**, your page may be showing an old answer. Reload with Ctrl+Shift+R (Cmd+Shift+R on a Mac), and the dev server sends every `fetch` again. If you expect **cached** and the call goes out on each reload, its options don't cache it, or the browser's DevTools are open with "Disable cache" ticked. Next.js takes that for a hard reload.

When the time in `revalidate` is over, Next.js answers from the cache once more and fetches a new copy in the background. You see both, the first as **cached** and the second as a normal call.

A function under `'use cache'` or `unstable_cache` doesn't run while its result is cached. Then no `fetch` is made, and there is nothing to list.

Under `next start`, Next.js 14 and later don't note why they cached a call. netbridge then takes the reason from the options of the call, so a call that is cached by a setting of its page has none.

## Bun and Deno

```bash
netbridge -- bun --hot server.ts
netbridge -- deno run --allow-net server.ts
```

An app on Bun (1.2.15 or later) or Deno (2.6.7 or later) shows up like one on Node. You see its calls with their bodies and lines, grouped under the request they were made for, and mock rules apply. The server can be `Bun.serve()`, `Deno.serve()` or one of `node:http`, which covers Hono, Elysia, Koa, Fastify and Next.js.

A few things are different there:

- `deno serve` loads no preload, so netbridge doesn't see it. Start the same file with `DENO_AUTO_SERVE=1 deno run`, or call `Deno.serve()` yourself.
- Deno needs `--allow-net`. If you allow only some hosts, netbridge prints the one to add, such as `--allow-net=127.0.0.1:4499`.
- On Deno, calls made in a `Worker` don't show up. Those of child processes do.
- Calls of a program that `bun build --compile` made don't show up.
- Up to version 1.4, Bun runs code of its own in place of the packages node-fetch and undici. Calls through these two and through `Bun.fetch()` show up from Bun 1.5 on.
- On Bun, calls through ky have no line. A request counts as done once your handler has answered it, also when the body is still on its way out.
- For compiled code, netbridge reads source maps from Bun 1.3 and Deno 2.8 on. Code that Vite runs on the server shows its file without a line.
- On Windows, a Turborepo that has Bun as its package manager needs `"globalPassThroughEnv": ["BUN_INSPECT_PRELOAD"]` in its `turbo.json`, or its apps on Bun don't show up.
- `--overlay` adds its bubble to the pages of `node:http` servers only.

## Python

```bash
netbridge -- python manage.py runserver
netbridge -- uvicorn main:app --reload
netbridge --keep-open -- python import.py
```

This works from Python 3.8 on, and you don't install or import anything in your Python project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures calls made with:

- `http.client` and urllib, which also covers urllib3, requests and boto3
- httpx 0.21 or later, HTTP/2 included, which also covers the OpenAI and Anthropic SDKs
- aiohttp
- grpcio 1.32 or later, with threads or asyncio, which also covers the Google Cloud clients. See [HTTP/2 and gRPC](#http2-and-grpc)

It groups the calls of a server under the request they were made for. Django, Flask, FastAPI, Starlette, Quart, Litestar, aiohttp, Tornado and Sanic all work, and so does any other WSGI or ASGI app under uvicorn, gunicorn, hypercorn, waitress, gevent or Werkzeug. The servers of grpcio work too, those on asyncio from grpcio 1.42 on. netbridge follows a request through `await` and into the threads and thread pools it uses.

A few things don't work, or work differently:

- netbridge gets into Python through `PYTHONPATH`. When npm or a tool on Python such as Pipenv, Hatch or honcho sets that variable for your app, netbridge adds its folder to the new value. In a Makefile, a Procfile or a shell file it can't, and the list stays empty. Write `PYTHONPATH="src:$PYTHONPATH"` there, or `$$PYTHONPATH` in a Makefile.
- If your app itself reads `PYTHONPATH` from a `.env` file, set it on the command instead: `PYTHONPATH=src netbridge -- python manage.py runserver`. python-dotenv leaves a variable alone that already has a value.
- `python -I`, `-E` and `-S` keep netbridge out, and so do apps packed with PyInstaller or pex.
- Calls through C libraries such as pycurl and curl_cffi don't show up. Neither do those of niquests, grpclib and Tornado's `AsyncHTTPClient`.
- Calls that a process pool or a Celery worker makes stand on their own, without the request that asked for them.
- `--overlay` doesn't add its bubble to the pages of a Python server.
- The traceback of a call that failed has a few more lines, from files in a folder named `_netbridge`.

## Ruby

```bash
netbridge -- bin/rails server
netbridge -- bin/dev                    # or foreman start, for all that the Procfile runs
netbridge --keep-open -- ruby import.rb
```

This works from Ruby 2.7 on, and you don't add a gem to your app. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures every call that goes through `Net::HTTP`. open-uri, Faraday, HTTParty, rest-client and net-http-persistent all use it, and so do the gems of AWS, Stripe, OpenAI and Anthropic. excon, httpclient and http.rb have connections of their own, and netbridge captures those too. The same goes for httpx from version 1.4 on and async-http from 0.56 on, over HTTP/2 as well. Typhoeus from 1.4 on and Curb from 0.9.11 on have libcurl do the work. Of their calls you see what libcurl sends, with the headers that it adds and each redirect that it follows. It also captures the calls of the grpc gem from version 1.28 on, which gruf and the Google Cloud clients are built on. See [HTTP/2 and gRPC](#http2-and-grpc).

It groups the calls of a server under the request they were made for. Rails, Sinatra and any other Rack app work, under Puma, Unicorn, Pitchfork, Falcon, Thin or WEBrick. The servers of the grpc gem work too. netbridge follows a request into the threads and fibers it starts, and into the thread pools of concurrent-ruby. Active Job uses one of these as long as you haven't set another queue.

A few things don't work, or work differently:

- netbridge gets into Ruby through `RUBYOPT`. When npm or another program on Node sets that variable for your app, netbridge adds its option to the new value. In a Makefile, a Procfile or a shell file it can't, and the list stays empty. Write `RUBYOPT="-W0 $RUBYOPT"` there, or `$$RUBYOPT` in a Makefile.
- foreman gives your app the variables of a `.env` file. If `RUBYOPT` is one of them, set it on the command instead: `RUBYOPT=-W0 netbridge -- foreman start`.
- If your app has Spring, it runs `bin/rails runner`, `bin/rake` and the like in a process that may have been there before netbridge. Then the list stays empty. Set `DISABLE_SPRING=1` for these.
- `ruby --disable=rubyopt` keeps netbridge out. JRuby and TruffleRuby run without it.
- Mock rules don't apply to requests that Curb has limits for, like `allowed_hosts` or its safe mode.
- Calls that a Sidekiq job makes stand on their own, without the request that asked for it. Under Falcon that also goes for those of an `Async` block, up to Ruby 3.1.
- `--overlay` doesn't add its bubble to the pages of a Ruby server.
- Up to Ruby 3.4 a backtrace can have a few more lines, from files named `<internal:netbridge/…>`.

## .NET

```bash
netbridge -- dotnet watch
netbridge -- dotnet run --project src/Shop.Api
netbridge --keep-open -- dotnet test
```

This works from .NET 6 on, and you don't add a package to your project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures every call that goes through `HttpClient`. RestSharp, Refit, Flurl, `HttpWebRequest` and `WebClient` all use it, and so do the SDKs of AWS, Azure, Stripe and OpenAI. gRPC calls through `Grpc.Net.Client` are in the list as well. See [HTTP/2 and gRPC](#http2-and-grpc).

It groups the calls of an ASP.NET Core server under the request they were made for, those of a gRPC service too. netbridge follows a request through `await` and `Task.Run`. If the command starts the app host of Aspire, you see the calls of all the projects it runs.

A few things don't work, or work differently:

- netbridge gets into .NET through `DOTNET_STARTUP_HOOKS`. When npm or `dotnet watch` sets that variable for your app, netbridge adds itself to the new value. In a Makefile or a shell file it can't, and the list stays empty. Write `DOTNET_STARTUP_HOOKS="hook.dll:$DOTNET_STARTUP_HOOKS"` there, or `$$DOTNET_STARTUP_HOOKS` in a Makefile.
- Apps published as trimmed or with Native AOT keep netbridge out. .NET Framework and Mono run without it.
- `HttpClient` itself tells netbridge about its calls. If your app turns that off, with `ActivityHeadersPropagator = null` or by setting `System.Net.Http.EnableActivityPropagation` to `false`, they don't show up.
- The request headers in the list lack the cookies of a `CookieContainer`. When a server asks for a password first, you see only the request that has it.
- A mock rule with a `response` doesn't work for an `HttpClient` that uses a proxy on another machine.
- `HttpClient` counts a mocked call as one to `127.0.0.1` in its metrics, because netbridge is what answers it.
- Calls that a background service makes stand on their own, also when a request asked for them. The same goes for those of an `HttpListener` server.
- Calls through the old `Grpc.Core` package don't show up.
- After a hot reload the lines may be off until the app starts again. An app published as a single file has no lines, and neither do calls through `HttpWebRequest.GetResponseAsync`, which .NET makes on another thread.
- `--overlay` doesn't add its bubble to the pages of a .NET server.

## Java

```bash
netbridge -- ./gradlew bootRun
netbridge -- mvn spring-boot:run
netbridge -- java -jar build/libs/shop.jar
netbridge --keep-open -- ./gradlew test
```

This works from Java 8 on, for Kotlin as well, and you don't add a dependency to your project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures calls made with:

- `HttpURLConnection` and `java.net.http.HttpClient`
- OkHttp 3.12 or later, which also covers Retrofit and the SDKs of OpenAI and Anthropic
- Apache HttpClient 4 and 5, which also covers the sync clients of AWS
- grpc-java. See [HTTP/2 and gRPC](#http2-and-grpc)

`RestTemplate`, `RestClient`, Feign, Unirest, the Jersey client and the SDKs of Stripe and Google Cloud Storage use one of these.

It groups the calls of a server under the request they were made for. Spring Boot works with Tomcat, Jetty or Undertow, and so do these servers without Spring, the `HttpServer` of the JDK and the servers of grpc-java. netbridge follows a request into thread pools, virtual threads, `CompletableFuture`, `@Async` methods and Kotlin coroutines. The files that Maven and Gradle download for the build aren't in the list.

A few things don't work, or work differently:

- Calls through clients built on Netty don't show up yet. That is `WebClient`, `AsyncHttpClient`, Vert.x and the async clients of AWS. Neither do those of the Jetty client and of Apache's async client. The requests that a WebFlux app gets don't show up either, so its calls stand on their own.
- netbridge gets into Java through `JAVA_TOOL_OPTIONS`, and each JVM prints a line on stderr that starts with `Picked up JAVA_TOOL_OPTIONS`. When npm or another program on Node sets that variable for your app, netbridge adds its option to the new value. In a Makefile or a shell file it can't, and the list stays empty. Write `JAVA_TOOL_OPTIONS="-Xmx1g $JAVA_TOOL_OPTIONS"` there, or `$$JAVA_TOOL_OPTIONS` in a Makefile.
- Native images of GraalVM run without it.
- An app that has a class archive of its own (`-XX:SharedArchiveFile`, `-XX:AOTCache`) starts without the archive, and the JVM prints a warning. With `-XX:AOTMode=on` the JVM doesn't start at all, so leave that option out.
- gRPC messages in another format than protobuf show up without their content, and the metadata that `CallCredentials` add isn't in the list.
- `--overlay` doesn't add its bubble to the pages of a Java server.

## Timing and streams

The time of a call has two parts: waiting for the response headers, then receiving the body. The waterfall draws the wait lighter, and the tooltip of the time column gives both numbers. A long wait means a slow server. A short wait and a long body mean a big or streamed download.

A response whose body is still coming after 100 ms shows up early, with its status and headers, and is complete when the last byte is in. That is what an LLM call looks like while it streams. If the app stops reading before the end, the status says `cut` and the body is what had arrived by then. If the app never reads a longer body, the call stays open in the list, as it does on the wire, until the app lets go of it.

The **timing** strip in the detail pane has one tick for each piece of the body as it came in. A `text/event-stream` body opens as a list of events, with the raw text one click away. For Anthropic and OpenAI streams netbridge also joins the deltas, so you can read what the model said.

## GraphQL

Every GraphQL call goes to the same `/graphql` url, so the list shows the operation instead: `query GetUser`, `mutation AddOrder`, or for a batch the first operation and a count. netbridge reads it from the request body or from `?query=`, persisted queries included. `op:GetUser` in the filter box finds it.

GraphQL servers answer 200 even when an operation fails, and put the failure in an `errors` array. netbridge marks such a call with a red **errors** tag. The Request tab shows the variables and the query of each operation apart from the JSON around them.

## HTTP/2 and gRPC

Calls through Node's `http2` module show up like all others. got and axios make them when you turn HTTP/2 on, and so do the clients for gRPC.

gRPC answers with HTTP status 200 even when a call fails, so the list shows the code the call ended with, such as `OK`, `NOT_FOUND` or `UNAVAILABLE`. The detail pane has the server's error message, the metadata, the trailers and the messages as JSON. Where a method streams, you get a list of its messages. `status:not_found` in the filter box finds a code by its name. `status:4xx` finds it too, along with every other code that puts the blame on the request.

On the wire the fields of a message have numbers. Their names are only in your `.proto` files. `@grpc/grpc-js` gives netbridge the message as your code had it, with names, and most of the others are built on that package. nice-grpc, NestJS and the Google Cloud clients are. The names are there too when Next.js or another bundler has put the package into its own files. In Python, Ruby, .NET and Java they come from the code that `protoc` generated. For a client on Node that isn't built on `@grpc/grpc-js`, such as Connect with its binary format, you see the numbers:

```json
{ "1": "7", "2": "Running shoe", "3": { "1": 4999, "2": "EUR" } }
```

The same goes for protobuf that is sent over plain HTTP.

What doesn't work yet:

- [Mock rules](#mocking-backends) don't apply to gRPC calls, or to anything else that goes through Node's `http2` module.
- netbridge can't [send a gRPC call again](#replay). Copy it as `grpcurl` and run that.
- On Python, a request to a gRPC server on asyncio shows up without the headers of its response, and one to a server with several ports may show up without its port.
- On Bun 1.2.15 `@grpc/grpc-js` gets no answers, and on Deno 2.6.7 the `http2` module is incomplete. Both are like that without netbridge too. Bun 1.3.14 and Deno 2.7.14 are fine.

## Tokens

A 401 usually comes down to the token. It has expired, was issued for another audience, or lacks a scope. netbridge decodes the JWTs in a request's headers and shows their claims on the Request tab: `iss`, `sub`, `aud`, `azp`, `scope`, and `exp` measured against the moment the call went out. A call made with an expired token gets a red **token expired** badge. The JWT can be in `Authorization: Bearer …` or `Authorization: DPoP …`, in a `DPoP` proof, or be the whole value of any other header.

This works with redaction on. The header value stays `«redacted»`. netbridge keeps the token's header and claims but never the signature, so nobody can replay a captured token. JWTs in a response body, such as a token endpoint's `access_token` and `id_token`, are on the Response tab. netbridge decodes tokens. It doesn't verify them.

## Mocking backends

A mock rule answers a call in place of the backend: with a response of your own, after a delay, or with a network failure. Use it when the backend doesn't exist yet, is down, or won't fail when you need it to. Your code stays as it is. A rule applies from the next call on, also in a dev server that is already running.

The quickest way starts from a captured call. Select it and press **mock**, and the editor opens with the captured response, for exactly that url. Untick "only this exact url" to match more. **mocks** in the header lists the rules, each with a switch to turn it off.

| Field | Meaning |
|---|---|
| `url` | a url substring, or a pattern where `*` matches anything (`https://api.test/users/*/orders`) |
| `exact` | `true` matches only this very url, query included, and takes `*` literally |
| `method` | empty for any |
| `response` | `{ "status", "headers", "body" }` to answer with. A JSON value as `body` is sent as JSON, `null` as no body. `set-cookie` takes a list for several cookies |
| `fail` | fail like a refused connection, with this message |
| `delayMs` | wait first. Without `response` or `fail` the call still goes to the real backend and its answer is held back, which simulates a slow network |
| `enabled` | `false` keeps the rule but turns it off |

The first enabled rule that matches wins. A rule looks at the method and the url, not at the body, so every GraphQL operation sent to one url gets the same answer. Calls a rule touched stay in the list with a `mock`, `mock fail` or `delayed` tag.

`--mocks <file>` loads rules from a JSON array and writes every change back, so you can commit a set of mocks with your code:

```json
[
  { "url": "/v1/users/me", "response": { "status": 200, "body": { "id": 1, "name": "Ada" } } },
  { "method": "POST", "url": "/v1/orders", "fail": "orders service down" },
  { "url": "api.example.com", "delayMs": 1500 }
]
```

Edit the file and the running app follows in about a second. netbridge tells you when a rule has a mistake in it, such as a `status` next to the `url` instead of inside `response`. At the start it stops there, later on it keeps the rules from before the edit. Without `--mocks`, rules live in memory only. **copy as a mocks file** in the rule list copies them in this format.

Mocks work for `fetch` and for the `http` and `https` modules, so also for axios, got, ky and node-fetch, and for every HTTP call that netbridge captures in Python, Ruby, .NET or Java. gRPC calls are captured but not mocked, and on Node, Bun and Deno the same goes for calls through undici's own API or the `http2` module. A call that Next.js answers from its cache never gets to the rules, so reload with Ctrl+Shift+R after you add one. A rule made in the UI or over the API takes a few milliseconds to reach a process that has just started. `fetch` waits for it, the `http` module can't, so use `--mocks` for calls made right at startup.

## The bubble (`--overlay`)

`netbridge --overlay -- next dev` adds a small bubble to the bottom-right corner of your app's pages, much like the Next.js dev indicator. It shows how many server calls the page made and whether any failed or repeated. Click it for the waterfall of each request since the page loaded: the page itself, then the API routes and server actions it called. **open in netbridge** leads from there to the full detail.

The count starts over when you go to another page, once that page makes a call. With the app open in several tabs, the API calls and navigations of the others count too, since a request doesn't say which tab sent it.

It's opt-in because it changes your HTML. On a page load, netbridge asks your server for an uncompressed response and appends one `<script>` tag. The bubble is an iframe served by netbridge, so captured data never enters your page's JavaScript. If React re-renders the whole document and drops the bubble, it puts itself back.

If the bubble doesn't show up:

- Reload the page. A tab that was open before netbridge started doesn't have it, and a client-side navigation doesn't add it.
- Check for a `Content-Security-Policy` header. netbridge skips pages that send one.

## Filtering

The filter box works like the one in the Chrome DevTools network panel. Terms separated by spaces must all match, case doesn't matter, and the filter survives a reload.

| Term | Shows requests that |
|---|---|
| `order_id` | contain it in the url, method, status, headers, error message or a text body |
| `-order_id` | don't contain it. A leading `-` turns any term into an exclusion |
| `url:/api/` | contain it in the url |
| `host:localhost:4318` | go to that host (port included). `domain:` works too |
| `host:=localhost:80` | go to exactly that host, so not to `localhost:8080`. A `=` after `host:`, `url:`, `path:`, `from:` or `op:` compares the whole value |
| `path:/v1/` | contain it in the path or query string |
| `method:post` | use that method |
| `status:404` `status:4xx` | got that status (`x` is any digit). `status:error` and `status:pending` match failed and in-flight requests, `status:not_found` a gRPC call that ended with this code |
| `source:http` | came from that source: `fetch`, `http`, `http2`, `grpc`, `undici`, `cache` (answered by Next.js), `inbound` (requests your server received) or `replay` |
| `from:lib/user.ts` `from:page.tsx:12` `from:getUser` | were made from that file, line or function. Every line in the detail pane counts, not only the one in the list |
| `op:GetUser` `op:mutation` | sent a GraphQL operation with that name or type. `operation:` works too |
| `kind:action` | inbound requests of that kind: `page`, `navigation`, `prefetch`, `action` or `api` |

A term with an unknown key is plain text, so you can type `localhost:4318` as it is. With a filter on, the counter next to the box reads `shown/total`, and its tooltip says how many requests are hidden.

The chips below the box add to it. Within a group any of them may match, so `4xx` and `5xx` together leave only the failures. The `time` boxes take `500`, `500ms`, `1s` or `1.5s`: max `1s` alone shows everything up to a second, min `500ms` alone only the slow calls.

### Hiding noise such as OpenTelemetry exports

An app that exports OpenTelemetry to a local collector sends `POST /v1/traces`, `/v1/metrics` and `/v1/logs` to `localhost:4318` every few seconds. That buries the calls you're debugging. Hide them with:

```
-host:localhost:4318
```

`-localhost:4318` works too, but it also hides any request that mentions the address in a header or body.

To hide them from the start, pass `--exclude`:

```bash
npx netbridge --exclude localhost:4318 -- pnpm dev
```

The UI then opens with `-url:localhost:4318` in the filter box. `--exclude` is repeatable and takes a url substring or any keyed term (`--exclude method:options`, `--exclude status:3xx`). It only changes the view. netbridge still captures those requests, exports them and serves them over the API. Each start adds its exclusions to the saved filter once, and you can edit or remove them in the box.

## Why not …?

| Alternative | The catch |
|---|---|
| Browser DevTools | Shows what the browser sends. Server-side traffic never touches the browser. |
| [Next.js Request Insights](https://nextjs.org/docs/app/guides/request-insights) | Next.js 16.5 and later, experimental. It lists the `fetch` calls of each request with url, cache status and duration. It has no headers or bodies, hides query strings, and leaves out axios and other `http` clients. |
| Node `--experimental-network-inspection` | Shows the calls of one process in Chrome, through `chrome://inspect`. Node refuses the flag in `NODE_OPTIONS`, so you can't add it to `npm run dev` or `next dev`, only to a `node` command, which for Next.js is [a long one](https://github.com/muhammedogz/netbridge/blob/main/docs/other-tools.md#with-nextjs). For a child process or the workers of a cluster you add ports in Chrome by hand. There are no request bodies. Response bodies arrive still compressed, or empty for `fetch` on Node 22. The list doesn't say which request of your server led to a call. |
| [node-network-devtools](https://github.com/GrinZero/node-network-devtools) | Shows the calls of a Node app in Chrome's Network panel, with HAR export and replay. `nnd dev` takes a file (`src/app.js`), not any command, and opens a tab for each process. It has no request bodies and misses the calls of worker threads and of `spawn('node')`. The other way is to call `register()` in the code of each process. With that, on Next.js 15 and 16, the `fetch` calls disappear from the panel once you save a file. The list is flat, without the page render or route behind each call. |
| OpenTelemetry | Spans carry metadata, never bodies. You have to set up instrumentation and run a local trace backend. |
| HTTP Toolkit / mitmproxy / Charles / Proxyman | You install an app and trust its CA certificate, or set `NODE_TLS_REJECT_UNAUTHORIZED=0`. Node ignores `HTTP_PROXY` unless you also set `NODE_USE_ENV_PROXY=1` (HTTP Toolkit sets Node up for you). A proxy can't tell which page render a call was made for. |
| `console.log` | You always forget one, and it's gone on the next request. |

[What other tools show of a Node app](https://github.com/muhammedogz/netbridge/blob/main/docs/other-tools.md) looks closer at the two that use Chrome's Network panel: which processes they see, what you can read about a call, and how they do with Next.js. It has screenshots, the versions that were tried and steps to check it yourself.

netbridge needs no proxy, no certificate and no code change. It takes any command, shows all of its processes in one list, and its UI opens in any browser.

## How it works

```
netbridge -- next dev
   │
   ├─ starts a local collector + web UI (127.0.0.1, your machine only)
   └─ spawns your command with NODE_OPTIONS="--require netbridge/preload"
        │  (Deno reads that too, for Bun it's BUN_INSPECT_PRELOAD,
        │  for Python a folder in PYTHONPATH, for Ruby RUBYOPT,
        │  for .NET DOTNET_STARTUP_HOOKS and for Java JAVA_TOOL_OPTIONS)
        │
        └─ the preload runs in EVERY Node, Bun and Deno process your tool spawns
           (Next.js workers included; env vars propagate where CLI flags can't)
             ├─ wraps globalThis.fetch       → fetch, ky, …
             ├─ wraps http/https.request     → axios, got, …
             ├─ wraps http2 and grpc-js      → gRPC, axios over HTTP/2, …
             ├─ listens on undici's channels → undici.request, Pool, …
             ├─ tracks the app's own server  → which request made each call
             ├─ reads the call stack         → which line of your code did
             ├─ watches the fetch of Next.js → calls its cache answers
             ├─ applies mock rules (kept in sync with the collector)
             └─ streams events to the collector (fire-and-forget)
```

- The preload runs before your framework does, so a `fetch` that the framework patches, as Next.js does for its cache, still goes through netbridge.
- If a script in your `package.json`, Makefile or shell file sets `NODE_OPTIONS`, and `bun run`, make or a shell runs it, netbridge puts a small bash script named `node` in front of the `PATH` (on Linux and macOS). That script adds netbridge's option to the new value, takes itself out of the `PATH` and starts your Node. A Turborepo that has Bun as its package manager gets one named `bun` as well.
- In Python, Ruby, .NET and Java an agent does the same job, and the collector does the rest. In Python and Ruby it wraps the HTTP clients and servers when your app loads them. In .NET it only listens to what `HttpClient` and ASP.NET Core report. In Java it adds a few instructions to the classes of the clients and servers as the JVM loads them. [docs/agents.md](https://github.com/muhammedogz/netbridge/blob/main/docs/agents.md) describes what an agent has to do, for anyone who'd like to add a language.
- netbridge decompresses gzip, brotli and deflate responses, and zstd where Node can.
- The capture layer never throws into your app and never keeps your process alive. The test suite makes the same calls with and without netbridge and compares what the app gets to see. A process that the netbridge CLI didn't start isn't touched.

## Security and privacy defaults

- The collector binds to `127.0.0.1` only.
- Web pages you have open can't reach it. It answers only requests addressed to a loopback host name, which blocks DNS rebinding, and refuses writes from any origin but its own UI. It accepts captures only from processes it started, which carry a token made for that run.
- netbridge redacts header values that hold a credential: any header whose name ends in `authorization`, `cookie`, `token`, `secret`, `password` or `key` (`x-api-key`, `private-token`, but not the likes of `idempotency-key`), any value that reads `Bearer …` or `Basic …`, and a JWT inside any other value. A secret in a header with another name, such as `x-session`, stays readable. `NETBRIDGE_REDACT=0` turns redaction off.
- netbridge keeps query strings and bodies as they are. A token or password in one is readable in the UI, in an export, and by an agent that uses the API or the MCP server.
- Any program on your machine can read the captures. There is no password.
- netbridge keeps the first 256 KB of each body (`NETBRIDGE_BODY_LIMIT` changes that).
- Captures live in memory, up to 4000 requests and 256 MB of bodies and headers (`NETBRIDGE_BUFFER_LIMIT`). The oldest go first. Nothing goes to disk, and nothing leaves your machine.
- This is a development tool. Keep it out of production processes.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `NETBRIDGE_BODY_LIMIT` | `256KB` | how much to keep of each request and response body, at most `32MB`. Takes a unit (`512KB`, `2MB`) or plain bytes |
| `NETBRIDGE_BUFFER_LIMIT` | `256MB` | total body and header size kept (collector and UI) before the oldest requests are dropped |
| `NETBRIDGE_REDACT` | `1` | redact sensitive header values |
| `NETBRIDGE_QUIET` | `0` | `1` suppresses the line each captured process prints in a terminal |
| `NETBRIDGE_ALLOWED_HOSTS` | | extra host names the UI may be opened under, comma-separated, for remote dev proxies (Codespaces, Gitpod). `localhost`, `127.0.0.1` and `[::1]` always work |

CLI flags:

- `--port <n>` picks the UI port. A busy port moves to the next free one; `0` takes any free one.
- `--exclude <pattern>` opens the UI with matching requests hidden, and is repeatable (see [Filtering](#filtering)).
- `--mocks <file>` loads and saves mock rules (see [Mocking backends](#mocking-backends)).
- `--overlay` adds the in-page bubble (see [The bubble](#the-bubble---overlay)).
- `--keep-open` keeps the UI up after the command ends, until Ctrl+C. It's meant for scripts and test runs.
- `--version` prints the installed version. The UI header and the start banner show it too.

## DevTools extension (optional)

`extension/` holds a Chrome DevTools panel, for people who'd rather stay inside DevTools. It finds the running netbridge and shows its UI next to the browser's Network tab. With several apps running through netbridge, it shows the one serving the page you're inspecting. See [extension/README.md](extension/README.md) for install steps.

## For AI agents

A coding agent that debugs your server usually guesses what went over the wire. netbridge gives it the captured traffic, in four ways.

**The skill.** [skills/netbridge](skills/netbridge/SKILL.md) teaches an agent how to run the app through netbridge, isolate one action, read its entries, mock a backend, and spot waterfalls and repeated calls. Install it with the [skills CLI](https://github.com/vercel-labs/skills), or copy `skills/netbridge/` into your agent's skills folder (`~/.claude/skills/` for Claude Code):

```bash
npx skills add muhammedogz/netbridge --skill netbridge    # -g installs it for every project
```

**The MCP server.** `netbridge mcp` lets the agent call netbridge as tools:

```bash
claude mcp add netbridge -- npx -y netbridge mcp
```

| Tool | Does |
|---|---|
| `list_requests` | lists captures with the lines of code that made them, filtered by url, text in headers or bodies, method, status, source, code, age, or the inbound request that made the calls |
| `list_hosts` | calls, failures and p50/p95/max duration per backend host |
| `get_request` | one request with its source lines, headers and decoded bodies |
| `get_call_tree` | one page render's calls with timing, repeats and sequential steps |
| `resend_request` | re-sends a capture, optionally edited |
| `clear_requests` | empties the buffer before the agent triggers something |
| `list_mocks`, `set_mock`, `delete_mock` | stub a backend while the agent works |

It finds the running collector on ports 4499 to 4518. With several running, it takes the one started in the agent's directory or closest to it, and names the others. The tools that change something (`resend_request`, `clear_requests`, `set_mock`, `delete_mock`) don't touch an app from an unrelated directory unless the agent passes its `port`. Set `NETBRIDGE_PORT` in its environment to pin one. It speaks the 2026-07-28 version of MCP as well as the older ones.

**The briefing.** The **AI agent** button in the header, also under "connect an agent" in the settings menu, has the MCP command for Claude Code and a config block for Cursor, Claude Desktop and other clients. Its **copy briefing** button is for agents without MCP. It copies a short text that lists the endpoints below, with a curl example, and explains how to read an entry. Paste it into the chat and the agent can read your traffic on its own.

**The AI prompt.** "AI prompt" in a request's copy menu copies the whole call, the lines of code that made it, and a task that fits how it ended. For a network failure it asks for the cause of the connection error, for a 5xx for the failure detail in the response. For a 4xx it asks what the server objected to and for a corrected request, for a success for an explanation and a review.

The endpoints, all on `127.0.0.1`:

| Endpoint | Returns |
|---|---|
| `GET /api/requests` | every captured request as a JSON array, with headers, full bodies, timing, source lines (`stack`) and errors. Optional query: `q=<text>` (in the url, headers, bodies or error), `parent=<id>` (the calls one inbound request made), `source=`, `since=<epoch ms>` (changed since then, or still running), `limit=<newest n>`, `summary=1` (no headers or bodies) |
| `GET /api/requests/<id>` | one entry |
| `GET /api/health` | `{ app: "netbridge", version, requests, now, ports, cwd, command }`, so scripts can find a running collector. `now` is its clock, `ports` are the ones the app listens on, and `cwd` and `command` say what was started where |
| `GET /events` | SSE stream: the mock rules (`mocks`), the capture so far in one or more `snapshot` events, then live capture events |
| `POST /api/clear` | empties the capture buffer |
| `POST /api/resend` | re-sends a captured request. `{"id"}` sends it as it was; add `method`, `url`, `headers` or `body` to edit it first. `headers` go on top of the captured ones: `null` leaves one out, and `"replaceHeaders": true` sends only yours. `"body": null` sends none. Needs `content-type: application/json`. Returns the finished replay entry |
| `GET /api/mocks` | the mock rules |
| `POST /api/mocks` | adds a rule, or replaces the one with the same `id`. `PUT` replaces the whole list. Needs `content-type: application/json` |
| `DELETE /api/mocks/<id>` | removes a rule |

## Replay

You can send any captured request again. `resend` sends it unchanged, `edit & resend` lets you change method, url, headers and body first. The replay shows up in the list as a new `replay` entry that links to the original. netbridge sends it, not your app. Agents do the same through `POST /api/resend`.

A replay goes out over HTTP/2 if the original did. What can differ:

- It leaves out header values that were redacted (`«redacted»`). Paste the real ones in the editor to send them.
- netbridge works out computed headers such as `host` and `content-length` again.
- It doesn't follow redirects, so a 302 shows as a 302.
- gRPC calls can't be sent again. Their copy menu has `grpcurl` instead.
- Of a body over the capture limit it sends only the part that was kept. Raise `NETBRIDGE_BODY_LIMIT` to replay large uploads.
- A `POST` turned into a `GET` leaves its body behind, unless you give it one.
- netbridge doesn't capture the body of an inbound request. To replay a `POST` your server received, use the API and pass its `body`.
- A signed single-use proof such as DPoP can't be made again, because the key is in your app. Servers usually reject such a replay, and the editor warns you when it sees one.

## Limitations

- netbridge shows HTTP calls. How long a page took to render or a route to resolve are spans inside the framework. Use tracing for those.
- Inbound requests (browser to your server) appear only as the parent of the calls they made. One that calls nothing doesn't show up. The browser's own DevTools covers that side.
- Next.js runs Edge middleware and Edge functions in a sandbox. netbridge lists the calls they send, but not the lines they came from, nor the calls that the cache answered. Mock rules don't apply to them, and up to Next.js 14 their bodies are missing.
- A `fetch` that MSW or nock answers inside your app never gets to netbridge.
- Calls through undici's own API (`undici.request()`, `Client`, `Pool`) get response bodies with undici 7 or later. Older versions report headers, status and timing only. Mock rules don't apply to them.
- [gRPC](#http2-and-grpc) calls can't be mocked or sent again, and calls through Node's `http2` module can't be mocked. Of a WebSocket you see the handshake at most, not the messages.
- A child process or worker thread that your code starts with an `env` of its own is captured only if that `env` includes what's in `process.env`.
- netbridge can't see processes that run on something other than Node, Bun, Deno, Python, Ruby, .NET or Java, such as curl or a Go server. [Bun and Deno](#bun-and-deno), [Python](#python), [Ruby](#ruby), [.NET](#net) and [Java](#java) have a few limits of their own.

## Development

```bash
pnpm install
pnpm build      # tsc → dist/, vite → ui/
pnpm test       # node:test suites against the built CLI (no network needed)
pnpm lint       # Biome
```

The agent for .NET needs the .NET SDK, version 10 or later, and the one for Java a JDK, version 11 or later. `pnpm build` leaves out an agent that it has no SDK for and builds the rest.

`node test/run.mjs <name>` runs only the matching suites (`node test/run.mjs clients`). The suites drive the real CLI against a local origin. They cover capture through fetch, http, http2, gRPC, undici and real clients (axios, got, ky, node-fetch), what an app sees with and without netbridge, request correlation, mock rules, the overlay, the MCP server, replay, the collector's guards, buffer limits and the CLI itself. `NETBRIDGE_HEAVY_TESTS=1` adds a slow case that pushes the collector past V8's maximum string length.

`node test/run.mjs runtimes` tests apps on Bun and Deno, and skips the one that isn't installed. `NETBRIDGE_TEST_RUNTIME=bun node test/run.mjs capture` runs the apps of another suite on Bun. For Deno, use `NETBRIDGE_TEST_RUNTIME="deno run -A"`.

`node test/run.mjs python` tests apps on Python. It takes the `python3` it finds and leaves out what needs a package you don't have. `test/fixtures/python/requirements.txt` lists the packages, and `NETBRIDGE_TEST_PYTHON=path/to/python` picks another Python, one that has to have them all.

`node test/run.mjs ruby` does the same for Ruby, with `ruby`, `test/fixtures/ruby/Gemfile` and `NETBRIDGE_TEST_RUBY`.

`node test/run.mjs dotnet` builds an app with the .NET SDK, which gets a few packages from NuGet the first time, and tests that. It runs on the newest .NET you have. `NETBRIDGE_TEST_DOTNET_FRAMEWORK=net8.0` picks another one, and `NETBRIDGE_TEST_DOTNET` another `dotnet`.

`node test/run.mjs java` compiles an app with the JDK in `JAVA_HOME` or on the `PATH`, which has to be version 17 or later, and tests that. It gets the libraries from Maven Central the first time. `NETBRIDGE_TEST_JAVA=path/to/java` runs the app on another Java, from version 8 on.

## License

MIT © Muhammed Oguz
