<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/logo-light.svg" alt="netbridge" height="48">
  </picture>
</h1>

[![CI](https://github.com/muhammedogz/netbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/muhammedogz/netbridge/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/netbridge)](https://www.npmjs.com/package/netbridge)

**The network tab your server never had.**

[Try the UI in your browser](https://muhammedogz.github.io/netbridge/) with the recorded calls of a demo shop.

Working with a coding agent? Paste this line into the chat:

```
Use netbridge to see the HTTP and gRPC calls my server makes instead of guessing what went over the wire. Start the app with `npx netbridge <its usual dev command>` in the background (for a script or a test run use `npx netbridge --keep-open <command>`), no code changes needed. It prints the address of its UI, http://localhost:4499 or the next free port. Then: `curl -X POST http://127.0.0.1:4499/api/clear`, trigger the action, and read `http://127.0.0.1:4499/api/requests?summary=1` (also q=<text>, parent=<id>, source=<kind>, limit=<n>). `/api/requests/<id>` has one call with headers, bodies, status, timing, error and the line of code that made it (stack). An entry with source "inbound" is a request my server got, and the calls it caused have its id as parentId. To fake a backend, POST {"url":"/v1/users","response":{"status":200,"body":{}}} as application/json to /api/mocks, or use "fail":"message" or "delayMs":1500 in place of "response". Credentials in headers read «redacted». The full guide is at https://raw.githubusercontent.com/muhammedogz/netbridge/main/skills/netbridge/SKILL.md
```

## What it does

Browser DevTools show what the browser sends. When your server calls an API, that call shows up nowhere. Run this in your project, and it does:

```bash
npx netbridge
```

```
  running: npm run dev  (from package.json)

  netbridge v0.13.2  UI  →  http://localhost:4499
```

It finds the dev command of your project and starts it. You can also put it in front of any command you use, like `npx netbridge next dev` or `npx netbridge python manage.py runserver`.

![The calls of a shop in Node and of its order service in Python, in one list. Each has its status, time, the request it was made for and its line of code, such as orders/app.py:12. Two failed, one of them because its token had expired](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/screenshot.png)

Open the URL. **Outgoing** lists each call as it happens, with its headers, bodies, status and timing, the line of your code that made it, and the page or API request it was made for. **Incoming** has those requests, each with its calls:

![A request to /products/42 and the six calls it made, drawn as a waterfall in three steps. netbridge says that the steps waited for each other, 644 ms in all, and that one call went out twice](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/incoming.png)

There is no proxy, no certificate and no code to change. It works for servers, scripts and tests in most languages, and for mobile apps.

## Pick your language

| | Try | More |
|---|---|---|
| Node.js, Next.js | `npx netbridge npm run dev` | [Node.js](https://github.com/muhammedogz/netbridge/blob/main/docs/node.md) |
| Bun, Deno | `npx netbridge bun --hot server.ts` | [Bun and Deno](https://github.com/muhammedogz/netbridge/blob/main/docs/bun-and-deno.md) |
| Python | `npx netbridge python manage.py runserver` | [Python](https://github.com/muhammedogz/netbridge/blob/main/docs/python.md) |
| Ruby | `npx netbridge bin/rails server` | [Ruby](https://github.com/muhammedogz/netbridge/blob/main/docs/ruby.md) |
| .NET | `npx netbridge dotnet watch` | [.NET](https://github.com/muhammedogz/netbridge/blob/main/docs/dotnet.md) |
| Java | `npx netbridge ./gradlew bootRun` | [Java](https://github.com/muhammedogz/netbridge/blob/main/docs/java.md) |
| Kotlin | `npx netbridge ./gradlew bootRun` | [Kotlin](https://github.com/muhammedogz/netbridge/blob/main/docs/kotlin.md), with Spring Boot. Ktor works on some of its engines |
| PHP | `npx netbridge php artisan serve` | [PHP](https://github.com/muhammedogz/netbridge/blob/main/docs/php.md) |
| Go | `npx netbridge go run .` | [Go](https://github.com/muhammedogz/netbridge/blob/main/docs/go.md), on Linux and macOS |
| Rust | `npx netbridge cargo run` | [Rust](https://github.com/muhammedogz/netbridge/blob/main/docs/rust.md), on Linux and macOS |
| Dart | `npx netbridge dart run bin/server.dart` | [Dart](https://github.com/muhammedogz/netbridge/blob/main/docs/dart.md) |
| Shell scripts | `npx netbridge ./deploy.sh` | [Shell scripts](https://github.com/muhammedogz/netbridge/blob/main/docs/shell.md), on Linux |
| C, C++ | `npx netbridge ./build/my-server` | [C and C++](https://github.com/muhammedogz/netbridge/blob/main/docs/c.md), on Linux |
| React Native, Expo | `npx netbridge expo start` | [React Native and Expo](https://github.com/muhammedogz/netbridge/blob/main/docs/react-native.md) |
| Flutter | `npx netbridge flutter run` | [Flutter](https://github.com/muhammedogz/netbridge/blob/main/docs/flutter.md) |

The pages list the commands for your framework. Tested with Next.js, NestJS, Express, Fastify, Hono, Nuxt, SvelteKit, React Router, TanStack Start, Astro, Django, FastAPI, Flask, Rails, Sinatra, Grape, Laravel, Symfony, Slim, Gin, Echo, chi, Fiber, Axum, Actix Web, Rocket, Spring Boot, Ktor and ASP.NET Core.

With a mobile app you see the calls that the app makes on the phone or in the emulator. Run its backend with netbridge too, and you see what that calls.

It follows every process that the command starts. If one command runs your Next.js app and the Rails API behind it, the calls of both are in one list.

netbridge itself needs Node 18 or later, whatever your app is written in. In a project with a `package.json` you can keep it: run `npm install -D netbridge` and `npx netbridge init`, which adds a `dev:netbridge` script.

## What you can do with a call

![A call that got a 401. Sent says that its token had expired 14 minutes before, and lists its three query parameters. Received has the JSON that came back](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/call.png)

- Search and filter, by url, status, time, header, body or line of code.
- Pause the list while you read. netbridge goes on capturing and says how many came in.
- See which calls of a page waited for each other, and which went out twice.
- Copy it as cURL, `fetch`, Python, a test double or a prompt. Export the session as HAR.
- Send it again, with changes if you like.
- Compare it with any other call. One that failed finds the last one that went well by itself.
- [Mock it](https://github.com/muhammedogz/netbridge/blob/main/docs/mocks.md): answer in place of the backend, hold the answer back, or have it fail.

gRPC calls show their messages as JSON and the code they ended with. A JWT shows its claims, and whether it had expired. An LLM stream shows the text that the model wrote. [The UI](https://github.com/muhammedogz/netbridge/blob/main/docs/ui.md) has all of it.

## Options

Options go before the command:

```bash
npx netbridge --open next dev                     # open the UI in the browser
npx netbridge --port 5000 bin/rails server        # another port for the UI
npx netbridge --hide localhost:4318 pnpm dev      # hide noise, such as OpenTelemetry exports
npx netbridge --mocks api.mocks.json go run .     # load and save mock rules
npx netbridge --overlay next dev                  # a bubble on your pages with their server calls (Node only)
```

[Configuration](https://github.com/muhammedogz/netbridge/blob/main/docs/configuration.md) lists the environment variables.

## For agents

The line at the top is enough to start. For regular use, install the skill or the MCP server:

```bash
npx skills add muhammedogz/netbridge --skill netbridge
claude mcp add netbridge -- npx -y netbridge mcp
```

[AI agents](https://github.com/muhammedogz/netbridge/blob/main/docs/ai-agents.md) has the tools and the HTTP API.

## Good to know

- Everything stays on your machine, in memory. The UI listens on `127.0.0.1` only, and netbridge hides credentials in headers. It doesn't hide those in urls and bodies.
- It's a tool for development. Keep it out of production. For a dev or test server that your team shares, there is [`--shared`](https://github.com/muhammedogz/netbridge/blob/main/docs/shared.md), with a password and hidden secrets. That is new and little tried.
- gRPC calls can't be mocked or sent again yet.
- A request from the browser is only listed if your server made a call for it.

[The other limits](https://github.com/muhammedogz/netbridge/blob/main/docs/configuration.md#what-it-cant-do), [how it compares to other tools](https://github.com/muhammedogz/netbridge/blob/main/docs/other-tools.md), [how it works and how to build it](https://github.com/muhammedogz/netbridge/blob/main/docs/development.md), [how to add a language](https://github.com/muhammedogz/netbridge/blob/main/docs/agents.md).

## License

MIT © Muhammed Oguz
