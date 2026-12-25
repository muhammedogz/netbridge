# Agents for other languages

netbridge has a part that runs inside your app. For Node, Bun and Deno that is the preload, in [src/capture](../src/capture). For any other language it is an agent: a small program in that language that notices the app's HTTP calls and tells the collector about them. They are in [agents](../agents): [Python](../agents/python), [Ruby](../agents/ruby), [.NET](../agents/dotnet), [Java](../agents/java), [PHP](../agents/php), [Go](../agents/go), [Rust](../agents/rust), [Dart](../agents/dart) and [libcurl](../agents/c).

This page is for people who change an agent or write a new one. It says what an agent has to do and what it sends.

## What an agent does

1. It gets into every process of the app without a change to the app. Most runtimes read an environment variable that can load code. For Python that is `PYTHONPATH`, with a `sitecustomize.py` in the folder it names, for Ruby `RUBYOPT`, with an option that loads a file, for .NET `DOTNET_STARTUP_HOOKS`, with the path of a DLL, for Java `JAVA_TOOL_OPTIONS`, with a `-javaagent` option, and for PHP `PHP_INI_SCAN_DIR`, with a folder whose `.ini` file has an `auto_prepend_file`. `captureEnv()` in [src/cli.ts](../src/cli.ts) sets the variable. [src/children.ts](../src/children.ts) keeps it in scripts that give it a value of their own. The agent for libcurl is loaded with `LD_PRELOAD`, which can stop programs that have nothing to do with it. So [src/curl.ts](../src/curl.ts) gives that to one process only, to `curl` or to the program that netbridge starts. It compiles the agent on the user's machine.

   Some languages have no such variable:

   - A Go program has the agent built in. [src/go.ts](../src/go.ts) puts a `go` in front of the `PATH` that adds `-overlay` to a build, so Go compiles changed copies of a few of its own files.
   - The same goes for Rust. [src/rust.ts](../src/rust.ts) sets `RUSTC_WRAPPER`, and [src/rust-patches.ts](../src/rust-patches.ts) has what changes in the crates.
   - For Dart netbridge adds options to the command, loads the agent through the VM service, and reads its messages from files, or over the VM service for Flutter. [src/dart.ts](../src/dart.ts) then opens the connection to the collector for the app.
2. It wraps the HTTP clients of the language. If the language itself reports what they do, as .NET does through a `DiagnosticListener`, it listens to that instead. The agent for PHP rewrites the calls in the source while PHP loads it.
3. It knows which request the app's server is handling when a call is made.
4. It applies the mock rules.

The app must not notice. An agent never raises an error into the app, never waits long for the collector and never keeps a process alive. When the collector is gone, calls go out as if there were no netbridge.

An agent reports what it sees, as it happens. The collector does everything else: it hides credentials, decodes tokens, decompresses bodies, finds their charset, reads the messages of gRPC, takes the times, shortens the paths of files and puts each call under its request. So an agent stays small, and all languages get the same.

## The connection

A process opens one connection to the collector, no later than for its first call, and keeps it until it ends. On PHP that is one connection for each web request that makes a call:

```
POST /ingest HTTP/1.1
host: 127.0.0.1:4499
content-type: application/x-ndjson
x-netbridge-token: <NETBRIDGE_TOKEN>
x-netbridge-live: 1
x-netbridge-agent: python
transfer-encoding: chunked
connection: close
```

`x-netbridge-agent` says that agent messages follow, and `x-netbridge-live` that this request lasts as long as the process does. Once it closes, the collector ends the calls that are still open. A forked process needs a connection of its own.

When the process ends, send the last chunk and read until the collector closes the connection. Then nothing is lost, and it takes a millisecond. Do that after everything else that runs at the end of a process, since the app may still make calls there.

The answer has status 200 and a body that never ends. Its first line is the list of mock rules, a JSON array. Whenever the rules change, the whole list comes again as another line. Of a `response` it has the `status` only, the collector keeps the headers and the body.

The answer takes a few milliseconds, or longer on a busy machine. Until it comes, an agent can't know that it is the collector that listens there, so it holds its messages back. The first call waits for the rules, or one with a mock rule would reach the real backend. The agents have it wait for two seconds at most, counted from when they connected, so calls that come later don't wait. That happens once for each connection. A process makes a new one after a `fork()` or when the collector was gone for a while. After those two seconds a thread waits for the answer and writes what has come up in the meantime. The end of the process waits for that too, again for two seconds at most.

These variables are set in every process:

| Variable | |
|---|---|
| `NETBRIDGE_PORT` | the collector's port on 127.0.0.1. Without it an agent does nothing |
| `NETBRIDGE_TOKEN` | the token for the header above |
| `NETBRIDGE_BODY_LIMIT` | how many bytes of each body to send |
| `NETBRIDGE_DEBUG` | print errors of the agent, for the people who work on it |

## Messages

A message is one line of JSON. The collector leaves out a message that has a field of the wrong type. With `NETBRIDGE_DEBUG=1` it prints which one that was. This is a call from its start to its end:

```json
{"id":"4711-1","phase":"start","ts":1798000000000.0,"pid":4711,"method":"POST","url":"https://api.example.com/orders","headers":[["content-type","application/json"]],"body":"eyJxdHkiOjJ9","stack":[{"file":"/app/shop/api.py","line":12,"name":"post"},{"file":"/app/shop/views.py","line":40,"name":"checkout"}],"parentId":"4711-0"}
{"id":"4711-1","phase":"response","ts":1798000000120.5,"status":201,"statusText":"Created","headers":[["content-type","application/json"]]}
{"id":"4711-1","phase":"body","ts":1798000000121.0,"body":"eyJpZCI6Nzd9"}
{"id":"4711-1","phase":"end","ts":1798000000121.2}
```

Every message has these three:

| Field | |
|---|---|
| `id` | the call's, made up by the agent. No other process may have the same |
| `phase` | what happened: `start`, `request`, `response`, `body`, `end` or `error` |
| `ts` | when it happened, in milliseconds since 1970. Take the time between two messages of a call from a clock that never jumps |

**`start`**: the call goes out.

| Field | |
|---|---|
| `pid`, `method`, `url` | |
| `headers` | a list of names and values, with what the client adds by itself. A name can be in there more than once |
| `body` | the first piece of the body in base64, if there is one already |
| `stack` | the lines of the app that led to the call, the innermost first, at most five. Each has the full path of its `file`, the `line` and the `name` of the function. Leave out what isn't known, except for the `file`. Leave out the client's own code. If no line is the app's, name that of the package that made the call |
| `parentId` | the `id` of the inbound request the app was handling |
| `mocked`, `mockAction` | the `id` of the mock rule that applied, and what it did: `response`, `fail` or `delay` |
| `source` | `inbound` for a request that the app's own server got, `grpc` for [a gRPC call](#grpc) |
| `http2` | `true` if it goes over HTTP/2 and the agent knows that by now |

**`request`**: there is more to the request. `body` has the next piece. `headers` and `url` replace what `start` had.

**`response`**: the status and the headers are in. It has `status`, `statusText` and `headers`. A client that hands out bodies only after it decompressed them sets `decoded` to `true`. All others send bodies as they came over the wire. `http2` is `true` if the call went over HTTP/2.

**`body`**: the next piece of the response body, in `body`.

**`end`**: the app has the whole response. `cancelled` is `true` if it stopped reading before the end. Send it whenever the end wasn't seen: the collector drops it for JSON that is whole. `trailers` has the headers that came after the body, as a list of names and values. The message can also have what `response` and `body` have.

**`error`**: the call failed, with the reason in `error`, for example `ConnectionRefusedError: [Errno 111] Connection refused`.

Of a body that is longer than `NETBRIDGE_BODY_LIMIT` an agent sends the first part and counts the rest: `size` is the number of bytes that a piece had, if there were more than `body` has.

## Inbound requests

A request that the app's server got is told like a call, with `"source":"inbound"`. Its bodies aren't needed. Send all of them. The collector shows a request only once a call names it as its `parentId`, so page assets and health checks stay out of the list. A call that starts more than two seconds after both the response and the last call of the request doesn't count toward it.

When the server starts to listen, one more message says on which port, so that the browser extension finds the right netbridge:

```json
{"kind":"listen","pid":4711,"port":8000}
```

## Calls the agent can't see

An empty list looks like a netbridge that is broken. So once the app makes a call with a client that the agent knows of but can't follow, it says so with the client's name, and once is enough:

```json
{"kind":"unseen","client":"Reactor Netty (WebClient)"}
```

The UI shows these names above the list. They are in `GET /api/health` too, as `unseen`, and netbridge prints a line for each one in the terminal. A name has 80 characters at most.

## gRPC

A gRPC call is told like any other. This one has a stream for an answer, and the server sent one message:

```json
{"id":"4711-2","phase":"start","ts":1798000000000.0,"pid":4711,"source":"grpc","method":"POST","url":"http://shop.test:50051/shop.v1.Shop/ListProducts","headers":[["content-type","application/grpc"]],"responseStream":true,"stack":[{"file":"/app/shop/api.py","line":30,"name":"products"}]}
{"kind":"types","files":["CgpzaG9wLnByb3RvEgdzaG9wLnYx…"]}
{"id":"4711-2","phase":"request","ts":1798000000000.4,"body":"CgRzaG9l","type":"shop.v1.ProductRequest"}
{"id":"4711-2","phase":"response","ts":1798000000020.0,"status":200,"headers":[["x-server","one"]]}
{"id":"4711-2","phase":"body","ts":1798000000020.3,"body":"CgE3","type":"shop.v1.Product"}
{"id":"4711-2","phase":"end","ts":1798000000021.0,"grpc":{"code":0},"trailers":[["x-took","3ms"]]}
```

The `url` is the one the call has over HTTP/2. It starts with `https` if the channel encrypts. Metadata is what `headers` and `trailers` hold, with binary values in base64. An agent adds the header `content-type: application/grpc` when the library doesn't tell of it.

| Field | |
|---|---|
| `requestStream`, `responseStream` | in `start`: `true` if that side is a stream of messages. The UI has a list for it |
| `body` | in `request` and `body`: one whole message as it is on the wire, without the five bytes in front of it. An empty message counts too: send it with an empty `body` |
| `type` | the full name of the message's type |
| `grpc` | in `end` and `error`: how the call ended, as its `code` and the `message` of the server |

A call ends with `end` if there was an answer, whatever its code says, and with `error` if there was none: the connection was refused, the message could not be written, or time was up before anything came back. Not every library tells these apart. With grpcio and the grpc gem a server that says `UNAVAILABLE` looks like one that can't be reached. The agents for Python and Ruby take `CANCELLED`, `DEADLINE_EXCEEDED` and `UNAVAILABLE` for an answer only if a message or metadata came along.

On the wire the fields of a message have numbers. Their names are in the `.proto` file, and the code that `protoc` generates has that file in it as a `FileDescriptorProto`. Before an agent sends the first message of a type, it sends that file and the ones it imports, each serialized and in base64, in a line with `"kind":"types"`. Some libraries only let you look at the types and don't give you the file. Then the agent writes one itself, as the one for Ruby does. The collector keeps them as long as the connection lasts, so after a new connection they have to come again. [src/protobuf.ts](../src/protobuf.ts) makes JSON of the messages. Those of a type that no file has get the numbers for names.

A request that a gRPC server of the app got is one with `"source":"inbound"` and `"http2":true`. Its `end` has `grpc` and `trailers` like that of a call.

## Mock rules

[Mocking backends](mocks.md) describes the fields of a rule. In the list each rule also has an `id`, `enabled`, and a `method` in upper case that is empty for any. The first enabled rule that matches applies. `mockMatches()` in [src/protocol.ts](../src/protocol.ts) says how to compare.

- `delayMs`: hold back the answer for this long. On its own it lets the call go out at once. A timeout that the app has set still applies.
- `fail`: fail with the error of a refused connection, with this text in it.
- `response`: send the call to `http://127.0.0.1:<port>/__mock/<id of the rule>` instead, with the `x-netbridge-token` header and without `host`, `origin` and `referer`. The collector answers in place of the backend. An agent that can't change the headers of a call without the app noticing, like the ones for libcurl and .NET, puts `?token=<token>` at the end of that URL. The headers of the backend may stay then. Where the app could get to see that URL, `?key=<key>` keeps the token out of it: the key is the HMAC-SHA256 of the rule's id with the token as its key, in hex. Or the call keeps the path and query of the backend's URL and has the header `x-netbridge-mock: <id of the rule, url-encoded>.<key>`.

What the app sees, such as the url of the response, is still that of the real backend.

## Calls to netbridge itself

An app can read the list of its calls or change the mock rules through [the HTTP API](ai-agents.md). An agent neither tells of such calls nor applies a rule to them. They are the ones to `127.0.0.1` or `localhost` with the collector's port.

## Tests

[test/agents.test.mjs](../test/agents.test.mjs) covers the collector's side with messages written by hand. [test/protobuf.test.mjs](../test/protobuf.test.mjs) covers the messages of gRPC. [test/python.test.mjs](../test/python.test.mjs), [test/ruby.test.mjs](../test/ruby.test.mjs), [test/dotnet.test.mjs](../test/dotnet.test.mjs), [test/java.test.mjs](../test/java.test.mjs), [test/php.test.mjs](../test/php.test.mjs), [test/go.test.mjs](../test/go.test.mjs), [test/rust.test.mjs](../test/rust.test.mjs), [test/dart.test.mjs](../test/dart.test.mjs), [test/shell.test.mjs](../test/shell.test.mjs) and [test/c.test.mjs](../test/c.test.mjs) run apps with and without netbridge and compare what they get to see, have every function of the agent fail in turn, and check how a process ends. An agent for another language needs the same.
