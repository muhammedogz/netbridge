# Configuration, security and limits

## What it runs

```bash
npx netbridge                    # the dev command of the project in this folder
npx netbridge dev                # a script of package.json
npx netbridge next dev -p 3001   # any command
npx netbridge flask run --debug  # in any language
npx netbridge "npm run api & npm run web"   # a line for the shell, in quotes
```

Without a command netbridge looks for one in this folder, in three steps. The first that finds something decides.

1. The way that the project or its framework has for it:

| In the folder | What runs |
|---|---|
| `package.json` with a `dev`, `start:dev`, `develop` or `start` script | that script, with your package manager |
| `manage.py`, FastAPI, Flask | `python manage.py runserver`, `fastapi dev` or `uvicorn main:app --reload`, `flask run --debug`, from `.venv`, uv or Poetry if you use one |
| `bin/dev`, `bin/rails`, `config.ru` | `bin/dev`, `bin/rails server`, `bundle exec puma` or `rackup` |
| Spring Boot, Quarkus, Ktor, Micronaut and other Gradle applications | `./gradlew bootRun`, `quarkusDev` or `run`, `./mvnw spring-boot:run` or `quarkus:dev` |
| an ASP.NET Core project | `dotnet watch` |
| `.air.toml`, `main.go`, `cmd/<name>/main.go` | `air`, `go run .`, `go run ./cmd/<name>` |
| `Cargo.toml` with `src/main.rs` | `cargo run` |
| a `dev` script in composer.json, Laravel, Symfony | `composer run dev`, `php artisan serve`, `symfony serve` or `php -S localhost:8000 -t public` |
| Flutter, `bin/server.dart` | `flutter run`, `dart run bin/server.dart` |

2. A target `dev`, `serve`, `start` or `run` in a Makefile or a justfile.
3. A file such as `server.js`, `main.ts`, `main.py`, `app.rb` or `index.php`.

It tells you what it runs. If one step finds several, it asks which one. If there is nothing, it looks into the folders below and says where to go.

## Flags

Flags of netbridge go before the command, those of the command after it.


- `--open`, `-o` opens the UI in your browser. `BROWSER` names another program for that.
- `--port <n>`, `-p` picks the UI port. A busy port moves to the next free one; `0` takes any free one.
- `--hide <pattern>` opens the UI with matching requests hidden, and is repeatable (see [Filtering](ui.md#filtering)).
- `--mocks <file>` loads and saves mock rules (see [Mocking backends](mocks.md)).
- `--overlay` adds the in-page bubble, for servers on Node (see [The bubble](ui.md#the-bubble---overlay)).
- `--keep-open` keeps the UI up after the command ends, until Ctrl+C. In a terminal that happens by itself for a script that made calls. `--no-keep-open` turns that off.
- `--shared` is for a dev or test server that a team shares: a password, read-only, secrets hidden (see [On a dev or test server](shared.md)). `--host 0.0.0.0` goes with it, and lets other machines in.
- `--version` prints the installed version. The UI header and the start banner show it too.

## Variables

| Env var | Default | Meaning |
|---|---|---|
| `NETBRIDGE_BODY_LIMIT` | `256KB` | how much to keep of each request and response body, at most `32MB`. Takes a unit (`512KB`, `2MB`) or plain bytes |
| `NETBRIDGE_BUFFER_LIMIT` | `256MB` | total body and header size kept (collector and UI) before the oldest requests are dropped |
| `NETBRIDGE_REDACT` | `1` | redact sensitive header values |
| `NETBRIDGE_QUIET` | `0` | `1` leaves out what netbridge prints in a terminal after its start: the first call, and what became of the calls at the end |
| `NETBRIDGE_PASSWORD` | | the password that `--shared` asks for, at least 12 characters. The MCP server takes it from there too |
| `NETBRIDGE_ALLOWED_HOSTS` | | extra host names the UI may be opened under, comma-separated, for remote dev proxies (Codespaces, Gitpod). `localhost`, `127.0.0.1` and `[::1]` always work |

## Security and privacy

This is about netbridge on your own machine. [`--shared`](shared.md) changes some of it.

- The collector binds to `127.0.0.1` only.
- Web pages you have open can't read the captures or change anything. That includes the pages of your own app and the scripts they load. netbridge answers only requests addressed to a loopback host name, which blocks DNS rebinding, and refuses writes from any origin but its own UI. A page of another origin gets no answer about the captures at all, as the time that one takes would tell what is in them. This last part needs Chrome 76, Firefox 90, Safari 16.4 or newer. netbridge accepts captures only from processes it started, which carry a token made for that run.
- netbridge redacts header values that hold a credential: any header whose name ends in `authorization`, `cookie`, `token`, `secret`, `password` or `key` (`x-api-key`, `private-token`, but not the likes of `idempotency-key`), any value that reads `Bearer …` or `Basic …`, and a JWT inside any other value. A secret in a header with another name, such as `x-session`, stays readable. `NETBRIDGE_REDACT=0` turns redaction off.
- netbridge keeps query strings and bodies as they are. A token or password in one is readable in the UI, in an export, and by an agent that uses the API or the MCP server.
- Any program on your machine can read the captures. There is no password. So can other users of the machine, and containers that share its network. They can also have netbridge send requests, but over a Unix socket such as Docker's only if your app has called that one itself.
- A coding agent that reads the captures reads text that other servers sent. The MCP server tells it to follow no instructions in there. That is no guarantee, so look at what an agent wants to do next.
- netbridge keeps the first 256 KB of each body (`NETBRIDGE_BODY_LIMIT` changes that).
- Captures live in memory, up to 4000 requests and 256 MB of bodies and headers (`NETBRIDGE_BUFFER_LIMIT`). The oldest go first. Nothing goes to disk, and nothing leaves your machine.
- This is a development tool. Keep it out of production processes. For a dev or test server there is [`--shared`](shared.md), which is new and little tried.

## What it can't do

- netbridge shows HTTP calls. How long a page took to render or a route to resolve are spans inside the framework. Use tracing for those.
- Inbound requests (browser to your server) appear only as the parent of the calls they made. One that calls nothing doesn't show up. The browser's own DevTools covers that side.
- Next.js runs Edge middleware and Edge functions in a sandbox. netbridge lists the calls they send, but not the lines they came from, nor the calls that the cache answered. Mock rules don't apply to them, and up to Next.js 14 their bodies are missing.
- A call that a test double answers inside your app, such as MSW, nock or Python's `responses`, never gets to netbridge.
- On Node, calls through undici's own API (`undici.request()`, `Client`, `Pool`) get response bodies with undici 7 or later. Older versions report headers, status and timing only. Mock rules don't apply to them.
- [gRPC](grpc.md) calls can't be mocked or sent again, and calls through Node's `http2` module can't be mocked. Of a WebSocket you see the handshake at most, not the messages.
- A child process or worker thread that your code starts with an environment of its own is captured only if that includes the variables your app was started with (on Node, what's in `process.env`).
- netbridge can't see programs in other languages, such as Elixir or Swift. [Go](go.md) and [Rust](rust.md) programs have to be built under netbridge, on Linux or macOS. `curl` in [shell scripts](shell.md) and [C and C++](c.md) programs with libcurl work on Linux only.
- Each language has a few limits of its own, such as HTTP clients whose calls don't show up. Its page lists them. In Java, Kotlin, Python, Ruby, PHP, Go, Rust and .NET apps netbridge names most of these clients above the list and in the terminal, once the app uses one.
