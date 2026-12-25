# The UI

The table lists each call with its method, url, status, time, size and the line of code that made it. The timeline column shows when the call ran within its request: calls that waited for each other step down, parallel ones line up. The calls are in the order they came, or [under the request that made them](#calls-per-request) if you turn that on. The list follows new traffic while you're scrolled to the bottom, and stays put when you scroll up or have a call open.

Click a row to read headers and bodies. JSON is coloured and folds, and every body has a copy and a download button. When `fetch` followed a redirect, the row is tagged `redirected` and the pane lists each hop. `↑` and `↓` (or `k` and `j`) walk the list with the pane following. A call that failed opens on its Response tab, any other on the tab you used last. `/` jumps to the filter box, and `Esc` closes the pane. `?` lists the keys and the filter syntax.

**Filter.** Type words to search urls, methods, statuses, headers, bodies and errors. **Filters ▾** narrows the list by status, method, source and duration. Each filter that is on stands next to the button, and a click there removes it. **4 failed** shows only what went wrong: a 4xx, a 5xx, no answer at all, or GraphQL errors in a 200. Press it again to see everything. [Filtering](#filtering) has the whole syntax.

**Copy.** Copies the selected call as Markdown, JSON, cURL, `fetch`, Python `requests` or an AI prompt, and a gRPC call as `grpcurl`. It also writes a test double, an MSW handler or a nock scope that answers with the captured status, headers and body.

The rest is in the **⋯** menu, with the theme, the [settings](#settings), the keys and the version:

**Export.** Downloads the session as JSON or as HAR 1.2, which Chrome DevTools and Insomnia open. Chrome shows the line of code in its Initiator column. With a filter on, the menu also offers only the calls that match.

**Hosts.** Adds up calls, failures, p50, p95 and max duration, and bytes received for every backend, busiest first. Click a host to filter the list to it. Replays don't count, nor do calls that a mock rule or a cache answered.

**Mock rules** and **Connect an AI agent** have pages of their own: [Mocking backends](mocks.md) and [For AI agents](ai-agents.md). While a mock rule is on, the top bar says so.

**Clear** empties the list. On a phone-sized screen it is in the ⋯ menu too, as is Filters.

netbridge stops when your command does. An open tab keeps what it has, so you can still read, filter, copy and export. After a script that made calls it stays up until you press Ctrl+C, if you started it in a terminal. Anywhere else, add `--keep-open`.

## Settings

**⋯ → Settings…** changes how the UI looks. A change shows at once, and in your other netbridge tabs too. The browser remembers it.

| Setting | Choices | Default |
|---|---|---|
| Theme | System, Light, Dark | System |
| Row height | 28 px, 24 px | 28 px |
| Method colours: a colour of its own for GET, POST and so on | on, off | off |
| Group calls: each call [under the request that made it](#calls-per-request) | on, off | off |
| Time as a bar: how long a call took, next to its time | on, off | off |
| Size column: how big each response was | on, off | off |
| Mocks button: when the top bar has it | While a rule is on, Always | While a rule is on |

**Reset to defaults** takes back all of them.

## Calls per request

netbridge knows which request your server was handling when it made a call. Turn on **Group calls** in the [settings](#settings), and the list shows that request as a header row with its calls below:

```
▾ 3 calls  dashboard   localhost:3000/        200   840 ms
     ×2    user        api.example.com/v1/    200   120 ms   app/layout.tsx:9
     ×2    user        api.example.com/v1/    200   118 ms   dashboard/page.tsx:14
           orders      api.example.com/v1/    200   300 ms   dashboard/page.tsx:15
```

Click the header row and its **Calls** tab draws a waterfall of everything the request called, with the step each call ran in. It counts two things:

- **Sequential steps.** Calls that overlap in time form one step. Five calls in five steps waited for each other, the classic Server Component waterfall. Five calls in one step ran in parallel.
- **Repeated calls**, marked `×2`. The same method, url and body went out more than once for one request, usually because two parts of the code each fetch the same thing. The tab names the lines that made them. The body counts, so different GraphQL queries to one endpoint are not repeats.

With Next.js the header row also says what the request was: `page` for a full page load, `nav` for a client-side navigation, `prefetch`, `action` for a server action, `api` for a route under `/api/`. A server action shows the function it ran, `saveOrder` rather than `POST /`, with its file in the tooltip. netbridge looks that up in the manifest the dev server writes under `.next`.

The `▸` caret folds a request's calls away. The header row counts them, and says in red how many failed: `1 failed` is a call that errored, answered 4xx or 5xx, or reported GraphQL errors. "for GET /dashboard" in a call's detail pane leads back to its request. Without grouping, the list has one row per call in the order they came. It leaves out inbound requests unless you ask for them: with the source `inbound` under **Filters**, or with `source:inbound` or a `kind:` in the filter box.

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

A term with an unknown key is plain text, so you can type `localhost:4318` as it is. With a filter on, the counter next to the box reads `3 of 24`, and its tooltip says how many requests are hidden.

In the grouped list, a call that matches brings the request it was made for along. If that request doesn't match itself, its row is dimmed, and neither the counter nor the export has it. A folded request stays folded and says `1 match` when there is one inside.

**Filters ▾** adds to it. Within a group any choice may match, so `4xx` and `5xx` together show both. The duration boxes take `500`, `500ms`, `1s` or `1.5s`: max `1s` alone shows everything up to a second, min `500ms` alone only the slow calls.

### Hiding noise such as OpenTelemetry exports

An app that exports OpenTelemetry to a local collector sends `POST /v1/traces`, `/v1/metrics` and `/v1/logs` to `localhost:4318` every few seconds. That buries the calls you're debugging. Hide them with:

```
-host:localhost:4318
```

`-localhost:4318` works too, but it also hides any request that mentions the address in a header or body.

To hide them from the start, pass `--hide`:

```bash
npx netbridge --hide localhost:4318 pnpm dev
```

The UI then opens with `-url:localhost:4318` in the filter box. `--hide` is repeatable and takes a url substring or any keyed term (`--hide method:options`, `--hide status:3xx`). It only changes the view. netbridge still captures those requests, exports them and serves them over the API. Each start adds its exclusions to the saved filter once, and you can edit or remove them in the box.

## Timing and streams

The time of a call has two parts: waiting for the response headers, then receiving the body. The waterfall draws the wait lighter, and the tooltip of the time column gives both numbers. A long wait means a slow server. A short wait and a long body mean a big or streamed download.

A response whose body is still coming after 100 ms shows up early, with its status and headers, and is complete when the last byte is in. That is what an LLM call looks like while it streams. If the app stops reading before the end, the status says `cut` and the body is what had arrived by then. If the app never reads a longer body, the call stays open in the list, as it does on the wire, until the app lets go of it.

The **timing** strip in the detail pane has one tick for each piece of the body as it came in. A `text/event-stream` body opens as a list of events, with the raw text one click away. For Anthropic and OpenAI streams netbridge also joins the deltas, so you can read what the model said.

## GraphQL

Every GraphQL call goes to the same `/graphql` url, so the list shows the operation instead: `query GetUser`, `mutation AddOrder`, or for a batch the first operation and a count. netbridge reads it from the request body or from `?query=`, persisted queries included. `op:GetUser` in the filter box finds it.

GraphQL servers answer 200 even when an operation fails, and put the failure in an `errors` array. netbridge marks such a call with a red **errors** tag. The Request tab shows the variables and the query of each operation apart from the JSON around them.

## Tokens

A 401 usually comes down to the token. It has expired, was issued for another audience, or lacks a scope. netbridge decodes the JWTs in a request's headers and shows their claims on the Request tab: `iss`, `sub`, `aud`, `azp`, `scope`, and `exp` measured against the moment the call went out. A call made with an expired token gets a red **token expired** badge. The JWT can be in `Authorization: Bearer …` or `Authorization: DPoP …`, in a `DPoP` proof, or be the whole value of any other header.

This works with redaction on. The header value stays `«redacted»`. netbridge keeps the token's header and claims but never the signature, so nobody can replay a captured token. JWTs in a response body, such as a token endpoint's `access_token` and `id_token`, are on the Response tab. netbridge decodes tokens. It doesn't verify them.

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

## The bubble (`--overlay`)

`npx netbridge --overlay next dev` adds a small bubble to the bottom-right corner of your app's pages, much like the Next.js dev indicator. It shows how many server calls the page made and whether any failed or repeated. Click it for the waterfall of each request since the page loaded: the page itself, then the API routes and server actions it called. **open in netbridge** leads from there to the full detail.

The count starts over when you go to another page, once that page makes a call. With the app open in several tabs, the API calls and navigations of the others count too, since a request doesn't say which tab sent it.

It's opt-in because it changes your HTML. On a page load, netbridge asks your server for an uncompressed response and appends one `<script>` tag. The bubble is an iframe served by netbridge, so captured data never enters your page's JavaScript. If React re-renders the whole document and drops the bubble, it puts itself back.

If the bubble doesn't show up:

- Reload the page. A tab that was open before netbridge started doesn't have it, and a client-side navigation doesn't add it.
- Check for a `Content-Security-Policy` header. netbridge skips pages that send one.

## DevTools extension (optional)

`extension/` holds a Chrome DevTools panel, for people who'd rather stay inside DevTools. It finds the running netbridge and shows its UI next to the browser's Network tab. With several apps running through netbridge, it shows the one serving the page you're inspecting. See [extension/README.md](../extension/README.md) for install steps.
