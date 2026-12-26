# Development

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

These work alike. Each one takes the program from the `PATH`, or the one that the variable names, and gets its packages the first time:

| Suite | Needs | Variable |
|---|---|---|
| `node --test test/php.test.mjs` | PHP 8.0 or later | `NETBRIDGE_TEST_PHP` |
| `node --test test/go.test.mjs` | Go 1.22 or later | `NETBRIDGE_TEST_GO` |
| `node --test test/rust.test.mjs` | Rust 1.79 or later | `NETBRIDGE_TEST_RUST=new` or `old`, for the set of crates |
| `node --test test/dart.test.mjs` | the Dart SDK | `NETBRIDGE_TEST_DART` |

`NETBRIDGE_TEST_FRAMEWORKS=node node test/run.mjs frameworks` starts an app in each framework of a language. [ci.yml](../.github/workflows/ci.yml) shows what the others need, and how to test React Native.

`node --test test/shell.test.mjs test/c.test.mjs` runs scripts with `curl` and a program in C, on Linux with `cc`.

## The website

`pnpm build:site` makes [the website](https://muhammedogz.github.io/netbridge/) from `site/`. To look at it, serve the result, with `npx serve site/dist` for example. The languages, the text for agents and the colours on it come from the README and the UI. The demo is the UI itself. It plays the traffic in `site/traffic.json`, which `node site/shop/record.js` records anew after a `pnpm build`.

[site.yml](../.github/workflows/site.yml) puts it online after each release, and when a change in `site/` gets to `main`.

## How it works

```
netbridge next dev
   │
   ├─ starts a local collector + web UI (127.0.0.1, your machine only)
   └─ spawns your command with NODE_OPTIONS="--require netbridge/preload"
        │  (Deno reads that too, for Bun it's BUN_INSPECT_PRELOAD,
        │  for Python a folder in PYTHONPATH, for Ruby RUBYOPT,
        │  for .NET DOTNET_STARTUP_HOOKS, for Java JAVA_TOOL_OPTIONS,
        │  for PHP PHP_INI_SCAN_DIR; Go and Rust programs are built with it)
        │
        ├─ an agent runs in the processes of the other languages, and does
        │  what the preload does on Node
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

- On Node, the preload runs before your framework does, so a `fetch` that the framework patches, as Next.js does for its cache, still goes through netbridge.
- If a script in your `package.json`, Makefile or shell file sets `NODE_OPTIONS`, and `bun run`, make or a shell runs it, netbridge puts a small bash script named `node` in front of the `PATH` (on Linux and macOS). That script adds netbridge's option to the new value, takes itself out of the `PATH` and starts your Node. A Turborepo that has Bun as its package manager gets one named `bun` as well.
- In every other language an agent does the same job, and the collector does the rest. In Python and Ruby it wraps the HTTP clients and servers when your app loads them. In .NET it only listens to what `HttpClient` and ASP.NET Core report. In Java it adds a few instructions to the classes of the clients and servers as the JVM loads them. In PHP it changes the calls in the source as PHP loads a file. Go and Rust compile changed copies of their HTTP libraries. [docs/agents.md](agents.md) describes what an agent has to do, for anyone who'd like to add a language.
- The collector decompresses gzip, brotli and deflate responses, and zstd where Node can.
- The capture layer never throws into your app and never keeps your process alive. The test suite makes the same calls with and without netbridge and compares what the app gets to see. A process that the netbridge CLI didn't start isn't touched.

## What it costs your app

The preload runs on your app's own thread, so it leaves all it can to the collector. With Node 26 on a laptop, a small call takes 0.3 to 0.5 ms more of the processor than it does alone. With Node 22 that is 0.4 to 1 ms. In a `next dev` server on Node 24, a route that makes two calls answers about 1 ms later. A response with 200 KB of JSON takes about 1 ms more. A process starts about 40 ms later and needs 6 to 11 MB more memory.

- Your app's process only copies the bytes of a body and sends them as they came. The collector decompresses them and turns them into text.
- `fetch` returns the response that Node made. netbridge sees the body at the point where undici, the HTTP client inside Node, hands it to `fetch`.
- netbridge changes `http`, `https`, `http2` and `child_process` when your app loads them. `tsc` and other programs that make no calls don't load them because of netbridge.
- The first few events go out one by one. When many follow, netbridge sends them together every 5 ms.
- A line of your code is looked up in its source map once, until that code changes.
- Before Node 24, `AsyncLocalStorage` makes every promise in a process slower. netbridge uses one to know which request made a call, and never a second.
