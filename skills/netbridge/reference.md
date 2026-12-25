# netbridge reference

The branches of step 3 in [SKILL.md](SKILL.md). Every endpoint is on the collector (`B=http://127.0.0.1:<port>`). Writes need `content-type: application/json`.

## Mock a backend

A mock rule answers the app's matching outbound calls itself. It goes live immediately, also in a dev server that is already running, with no change to the app. Use it to work without a backend, to force an error path, or to simulate a slow network.

```bash
# canned JSON answer
curl -s -X POST $B/api/mocks -H 'content-type: application/json' \
  -d '{"url": "/v1/users/me", "response": {"status": 200, "body": {"id": 1, "name": "Ada"}}}'
# refused connection for one method
curl -s -X POST $B/api/mocks -H 'content-type: application/json' \
  -d '{"method": "POST", "url": "/v1/orders", "fail": "orders service down"}'
# real backend, answer held back 1.5 s
curl -s -X POST $B/api/mocks -H 'content-type: application/json' \
  -d '{"url": "api.example.com", "delayMs": 1500}'

curl -s $B/api/mocks                       # list (each rule got an id: m1, m2, …)
curl -s -X DELETE $B/api/mocks/m1          # remove one
```

| Field | Meaning |
|---|---|
| `url` | required. A substring of the url, or a pattern where `*` matches anything and the pattern must cover the whole url (`https://api.test/users/*/orders`) |
| `exact` | `true` matches only this very url, query included, and takes `*` literally |
| `method` | empty or missing for any method |
| `response` | `{ "status", "headers"?, "body"? }`. A JSON value as `body` is sent as JSON, `null` as no body. `set-cookie` takes a list for several cookies |
| `fail` | fail like a refused connection, with this message. Exclusive with `response` |
| `delayMs` | wait first (0–120000). Alone, it delays the real backend's answer |
| `enabled` | `false` keeps the rule but turns it off |
| `id` | send an existing id to replace that rule |

- The first enabled rule that matches wins.
- A rule sees the method and the url, not the body: every GraphQL operation sent to one url gets the same answer.
- A call that Next.js answers from its cache (`source: "cache"`) never gets to the rules. Request the page with `cache-control: no-cache` to have it go out.
- Calls a rule touched stay in the capture with `mocked: "<rule id>"` and `mockAction`, so you see what the app actually received.
- Rules cover the captured HTTP calls of an app in any language, on a phone too. gRPC calls are captured but not mocked. On Node, Bun and Deno, rules cover `fetch` and the `http`/`https` modules (axios, got, ky, node-fetch, …), but not calls through undici's own API (`undici.request`, `Client`, `Pool`) or the `http2` module, nor those of Next.js Edge code.
- `PUT /api/mocks` with a JSON array replaces the whole list. `npx netbridge --mocks mocks.json …` loads rules from a file and saves every change back to it, so a mock set can live in the repo. Edits to the file go live in about a second.
- A malformed rule is refused with the reason (400 from the API; in the file, netbridge doesn't start, or keeps the rules from before the edit).
- A Node process that has just started may make its first calls through the `http` module before a rule added over the API reaches it. For calls at startup, use `--mocks`.
- Remove the rules you added when you're done: they keep answering until the collector stops.

Done when a fresh capture of the call shows `mocked` set and the app behaves as the rule dictates.

## Resend a request

```bash
curl -s -X POST $B/api/resend -H 'content-type: application/json' -d '{"id": "<id>"}'
curl -s -X POST $B/api/resend -H 'content-type: application/json' \
  -d '{"id": "<id>", "url": "https://api.test/v2/orders", "headers": {"authorization": "Bearer …"}, "body": "{\"qty\":2}"}'
```

The collector sends it and returns the settled entry (`source: "replay"`, `replayOf: <original id>`). `headers` go on top of the captured ones; `null` leaves one out, and `"replaceHeaders": true` sends only yours. `"body": null` sends no body, and a `POST` turned into a `GET` leaves its body behind unless you pass one.

- Header values redacted at capture are dropped from the replay. Pass real values in `headers`, or start the app with `NETBRIDGE_REDACT=0` so the capture keeps them.
- `host`, `content-length` and similar headers are recomputed.
- Redirects are not followed.
- What went over HTTP/2 goes over HTTP/2 again.
- A gRPC call can't be sent again (400). Use `grpcurl`; the copy menu in the UI writes the command.
- Of a body cut at capture (`reqBodyTruncated`), only the kept part is sent. Pass the whole `body`, or raise `NETBRIDGE_BODY_LIMIT` and capture again.
- The body of an `inbound` request isn't captured: to replay a `POST` the server received, pass its `body`.
- Signed single-use proofs (DPoP, nonces) can't be regenerated, so servers usually reject a replay that carries one.

## Waterfalls and repeated calls

Each outbound call made while the server handled an inbound request carries that request's id in `parentId`. The correlation needs no app setup. On Node, Bun and Deno it follows `await`s, timers and promise chains, in Python and .NET `await`s and threads, in Ruby threads and fibers, on the JVM thread pools and coroutines, in Go goroutines, in Rust the tasks of tokio. Calls of C and C++ servers have no parent.

```bash
curl -s "$B/api/requests?summary=1&source=inbound" | jq '.[] | {id, method, url, status, durationMs}'
curl -s "$B/api/requests?summary=1&parent=<inbound id>" | jq '.[] | {url, source, status, ts, durationMs, key, stack}'
```

- An entry's `ts` is when it last changed: its end time once settled. It started at `ts - durationMs`.
- Calls whose start/end ranges don't overlap waited on each other. Many sequential steps in one request are worth a look: calls that don't need each other's answer can start together, with `Promise.all`, `asyncio.gather`, `Task.WhenAll`, goroutines or whatever the language has for it.
- Summaries carry `key`: method + url + a hash of the request body (for one that was cut, of the kept part and its size) + a hash of the headers that say who asks, such as `authorization`, `cookie` or `x-tenant-id`. A JWT counts by its claims; other hidden values can't be told apart. Two calls with the same `key` under one parent are a repeated call. For reads that usually means that two parts of the code each fetch the same thing and could share the answer (in React Server Components, with `cache()`); a `POST`, `PUT`, `PATCH` or `DELETE` may be sent twice on purpose, so find out before you merge two. Their `stack` says which places ask for the same thing. Leave out those with `source: "cache"`, which didn't go out again. Different GraphQL queries to one endpoint have different keys.
- Work right after the response (Next's `after()`, a log flush) still counts toward the request. A call that starts more than 2 s after the response and the request's last call is left unparented.

The MCP tool `get_call_tree` computes all of this for you: the timeline, repeats and the number of sequential steps.

## MCP server

`npx netbridge mcp` is a stdio MCP server over a running collector. Register it once:

```bash
claude mcp add netbridge -- npx -y netbridge mcp
```

Other clients take the usual config block:

```json
{ "mcpServers": { "netbridge": { "command": "npx", "args": ["-y", "netbridge", "mcp"] } } }
```

| Tool | Does |
|---|---|
| `list_hosts` | calls, failures, p50/p95/max duration and bytes per backend host: which service is slow or failing |
| `list_requests` | summaries, filtered by `url` (substring), `search` (text in the url, headers, bodies or error), `method`, `status` (`404`, `4xx`, `error`, `pending`, the code of a gRPC call such as `not_found`, or several: `4xx,5xx,error`), `source`, `from` (the code that made the call: a file path or part of one, a line such as `app/page.tsx:12`, or a function name), `parent`, `sinceSeconds`; newest `limit` (default 50) |
| `get_request` | one entry with its source lines, headers and decoded bodies (`maxBodyChars` per body) |
| `get_call_tree` | one inbound request's calls as a timeline with repeats and sequential steps; the latest one without `id` |
| `resend_request` | as `POST /api/resend` |
| `clear_requests` | empty the buffer |
| `list_mocks` / `set_mock` / `delete_mock` | as `/api/mocks` |

It finds the collector on ports 4499–4518. With several netbridge runs at once it takes the one started in the agent's directory, or closest to it, and names the others; set `NETBRIDGE_PORT=<port>` in the MCP server's environment, or pass `port` to a tool, to choose. `resend_request`, `clear_requests`, `set_mock` and `delete_mock` refuse an app started in an unrelated directory unless you pass its `port`.

## All endpoints

| Endpoint | Returns |
|---|---|
| `GET /api/requests` | every entry as a JSON array. Query: `q=<text>`, `parent=`, `source=`, `since=<epoch ms>` (changed since then, or still running), `limit=<newest n>`, `summary=1` |
| `GET /api/requests/<id>` | one entry |
| `GET /api/health` | `{ app: "netbridge", version, requests, now, ports, unseen, cwd, command }`; `now` is the collector's clock, `ports` are the ones the app listens on, `unseen` names HTTP clients that the app uses but netbridge can't see |
| `GET /events` | SSE: the mock rules (`mocks`), the capture so far in one or more `snapshot` events, then live capture events |
| `POST /api/clear` | empties the buffer (204) |
| `POST /api/resend` | see above |
| `GET` / `POST` / `PUT /api/mocks`, `DELETE /api/mocks/<id>` | see above |
