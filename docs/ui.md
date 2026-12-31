# The UI

The list has two tabs. **Outgoing** has every call your app made: its status, method, time and name, the request it was made for, and the line of code that made it. **Incoming** has the requests your server answered, each with [what stands out about its calls](#calls-per-request). A script that answers no requests gets no tabs. `1 failed` in red next to **Incoming** counts requests that failed although all their calls went well, since nothing in Outgoing shows those.

Both tabs are in the order things came. A click on **Time** puts the slowest first in that tab, and another click takes that back. The list follows new traffic while you're scrolled to the bottom. With a row open, or when you scrolled up, the rows in view stay where they are, and a button below the list says what came in: `↓ 12 new, 3 failed`. Click it to go there; the new rows light up for a moment.

Click a row to open [it](#a-call) next to the list, which then keeps the status, method, time and name. In Outgoing, a grey bar on the left marks the other calls of the same request. Each tab remembers what you had open and where you were. The address of the page has the open entry in it, so a copied link leads back to it as long as netbridge has it.

A right click on a row copies it, [compares it](#comparing-two-calls) with the open call, resends it, answers its url with a 500 from now on, hides calls like it, or shows only its host. Hiding adds a term to the filter, which counts for both tabs. A request that is opened still shows all of its calls. **Undo** in the note that says so takes it out again.

| Key | Does |
|---|---|
| `↑` `↓` or `k` `j` | walk the list, with the pane following. With nothing open they start at the rows in view. In a call that you opened from its request, they walk the calls of that request. Once the focus is in the pane, `↑` and `↓` scroll it, and `k` and `j` still walk |
| `n` | goes to the next one that failed, and after the last one to the first again |
| `Enter` | goes into the pane of the selected row, so that `↑` `↓` scroll it and `Tab` reaches its buttons |
| `m` | opens the menu of what is open: at its row, or on top of the pane when the row isn't in view |
| `/` | goes to the filter box |
| `Esc` | leaves the filter box or closes a menu. From a call that you opened from its request it goes back to the request, and then closes that |
| `p` | pauses the list, or resumes it |
| `?` | shows the keys and the filter syntax |

**Filter.** Type words to search urls, methods, statuses, headers, bodies and errors. The `×` in the box empties it. **Filters ▾** narrows the list by status, method, source and duration. Each filter that is on stands next to the button, and a click there removes it. **4 failed** shows only what went wrong: a 4xx, a 5xx, no answer at all, or GraphQL errors in a 200. In Outgoing it counts calls, also when they are [grouped](#calls-per-request). In Incoming, one with a failed call counts too. Press it again to see everything. [Filtering](#filtering) has the whole syntax.

The rest is in the **⋯** menu of the top bar, with the theme, the [settings](#settings), the keys and the version:

**Export.** Downloads the session as JSON or as HAR 1.2, which Chrome DevTools and Insomnia open. Chrome shows the line of code in its Initiator column. The menu also offers only what is shown, unless that is the entire session: in Outgoing the calls, in Incoming the requests with all of their calls, also those that the filter hides.

**Hosts.** Adds up calls, failures, p50, p95 and max duration, and bytes received for every backend, busiest first. Click a host to see only its calls. Replays don't count, nor do calls that a mock rule or a cache answered.

**Mock rules** and **Connect an AI agent** have pages of their own: [Mocking backends](mocks.md) and [For AI agents](ai-agents.md). While a mock rule is on, the top bar says so.

**Pause** keeps new rows out while you look at something. Calls that are in the list already still finish. netbridge goes on capturing, and agents and the HTTP API see everything. The button then says how much came in meanwhile, `Resume, 12 new`, and a click shows it. Until then, **Hosts** and the exports go by what is in the list. What you ask for shows all the same: the replay of a call that you resend, or an entry that a link leads to, with its request and the other calls of that. Entries that leave netbridge's buffer stay in the paused list and go when you resume. A restart of netbridge or a reload of the page ends the pause.

**Clear** empties the list, which stays paused if it was. On a phone-sized screen Pause and Clear are in the ⋯ menu too, as is Filters.

netbridge stops when your command does. An open tab keeps what it has, so you can still read, filter, copy and export. Resending and mocking need a running netbridge. After a script that made calls it stays up until you press Ctrl+C, if you started it in a terminal. Anywhere else, add `--keep-open`.

## A call

![A call that got a 401. Sent says that its token had expired 14 minutes before, and lists its three query parameters. Received has the JSON that came back](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/call.png)

The pane shows **Sent** and **Received** side by side, or one below the other when it is narrow. A call that failed then has Received first. The headers are a line above each body: click it to open them, and they stay open on the next call too. The query parameters of the url are a table under Sent, decoded and in the order they were sent. More than a handful, or long ones, are folded, as are those of a GraphQL call. JSON folds. The buttons next to a title copy the body, download it, or show it as plain text. An image is drawn, protobuf is shown by field number, and a body that was cut or is binary says so. If no response came, Received has the reason.

The line below the url has the status, the time (its tooltip says when the call started), the line of your code that made it, and the request it was made for, such as `in GET /products/42, 5 of 6`. Click the line of code for the [whole way there](#which-line-made-the-call), and the request to open that in Incoming. There a grey bar marks the call you came from, and it is still open in Outgoing when you go back.

**Copy** copies the call as cURL, or a gRPC call as `grpcurl`. **Resend** [sends it again](#replay). The **⋯** next to them has the rest:

- [Compare](#comparing-two-calls) it with another call.
- Edit the call and resend it, or [mock](mocks.md) it, starting from the captured response.
- Copy it for an agent, or its url.
- **Copy as…** has Markdown, JSON, `fetch` and Python `requests`, and test doubles: an MSW handler or a nock scope that answers with the captured status, headers and body.
- Download the entry as JSON.

Drag the line between the list and the pane to give either more room, or focus it and press `←` and `→`. A double-click takes the default back. On a phone the pane covers the list, and the arrow on top leads back.

## Comparing two calls

**Any two calls.** Open one, right-click the other, and choose **Compare with the open call**. They can both be good, or go to different endpoints.

**A call that failed** has **compare with one that went well** below its url, if there is one in the list. It shows only what differs, what was sent first and then what came back:

```
request header x-tenant   acme       none
token aud                 "orders"   "account"
request body items[0].qty 2          "2"
status                    200        401
```

netbridge takes the last good call before the failed one, to the same method, host and path, or for GraphQL with the same operation. If there is none with the same path, one with another id in it will do. Answers from a mock rule or a cache don't count as good. **⋯ → Compare…** is there for every call, and compares a replay with the call that it replays.

The box at the top has the last calls to choose another one from, those to the same endpoint first.

- JSON is compared field by field, forms by field, and other text by line. The items of a list go by their `id` if each has one of its own.
- A JWT is compared by its claims, its algorithm and key, and whether it had expired. If a call has more than one, each row names the header that its token came in.
- Headers that differ with every call, such as `date` and request ids, are only named below the table. So are those with a value that netbridge hid: they may differ, and it can't tell.
- What differs doesn't have to be the cause.

**Copy as text** is for an issue or a chat. It has the values as they are, so look for secrets in urls and bodies first.

## Settings

**⋯ → Settings…** changes how the UI looks. A change shows at once, and in your other netbridge tabs too. The browser remembers it.

| Setting | Choices | Default |
|---|---|---|
| Theme | System, Light, Dark | System |
| Colours, each with a light and a dark version | Default, Catppuccin, Gruvbox, Solarized, Tokyo Night, High contrast | Default |
| Row height | 28 px, 24 px | 28 px |
| Method colours: a colour of its own for GET, POST and so on | on, off | off |
| Group calls: each call [under the request that made it](#calls-per-request) | on, off | off |
| Time as a bar, next to the time: when a call ran within its request, and in Incoming when each of its calls ran. Needs a wide list, so it goes while a call is open | on, off | off |
| Size column, in Outgoing: how big each response was. Needs a wide list, too | on, off | off |
| Mocks button: when the top bar has it | While a rule is on, Always | While a rule is on |

**Reset to defaults** takes back all of them.

## Calls per request

netbridge knows which request your server was handling when it made a call. The **Incoming** tab has a row for each request, and says what is worth a look:

```
200   GET    582 ms   /products/42              6 calls · 3 in sequence · me called twice
200   GET    146 ms   /cart    1 failed call    3 calls
500   GET    103 ms   /orders  its calls were fine    1 call
```

![A request to /products/42 and the six calls it made, drawn as a waterfall in three steps. netbridge says that the steps waited for each other, 644 ms in all, and that one call went out twice](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/incoming.png)

Click a row and the pane draws a waterfall of everything the request called. Each of those rows opens its call, and `Esc`, `✕` or `‹ GET /products/42` lead back to the request as you left it. Bars are grey unless the call failed; the solid part is the wait for the headers, the lighter part the body. The number in front is the step a call ran in. Above the rows stands what is worth a look, and a click explains it:

- **3 in sequence.** Calls that overlap in time form one step. Five calls in five steps waited for each other, five in one step ran in parallel. The explanation adds up the waits and says about how long the calls would take if none had to wait. netbridge can't know which calls need the answer of another one.
- **me called twice.** The same method, url and body went out more than once for one request, usually because two parts of the code each fetch the same thing. The explanation names the lines that made them. For calls that only read it says that one could do; a `POST`, `PUT`, `PATCH` or `DELETE` may well be meant to go out twice. The body counts, so different GraphQL queries to one endpoint are not repeats. Nor are calls with another `authorization`, cookie, API key or tenant header. Where netbridge hid those values it can't compare them, and says so; of a JWT it compares the claims.
- **1 failed.** Which calls failed, and what they answered.

**Copy for agent** in an explanation copies it with the request, its calls and their lines of code, and a task. **Copy** at the top copies the request with its calls. When a request failed although all its calls went well, the pane says so in red: the cause is in your own code.

With Next.js the row also says what the request was, unless it was a plain page load or a route under `/api/`: `nav` for a client-side navigation, `prefetch`, or `action` for a server action. A server action shows the function it ran, `saveOrder` rather than `POST /`, with its file in the tooltip. netbridge looks that up in the manifest the dev server writes under `.next`.

To have both in one list, turn on **Group calls** in the [settings](#settings). Outgoing then shows each request as a row with its calls below it, and `▸` folds them away. The Incoming tab stays as it is.

You don't set anything up for this, and it works in every language but C and C++. On Node, Bun and Deno netbridge follows each request through `await`s, timers and promise chains, for servers on `http`, `https` and `http2`, gRPC servers among them, and for `Bun.serve()` and `Deno.serve()`. In other languages it follows the threads, tasks, coroutines or goroutines. [The page of each language](../README.md#pick-your-language) names the servers and what doesn't work. A request that calls nothing isn't listed, which keeps static files and HMR pings out. Calls made outside any request, at startup or in a cron job, stand on their own. So do those of a child process or a worker thread that a request started.

Work right after the response, such as a background task, Next's `after()` or a log flush, still counts toward the request. A call that starts more than 2 s after the response and after the request's last call doesn't. Without that limit, an OpenTelemetry export would land under whichever request first started its timer.

## Which line made the call

![The list of calls. The last column has the file and line each came from, such as shop/app/cart/page.js:6 or orders/app.py:12](https://raw.githubusercontent.com/muhammedogz/netbridge/main/docs/source-lines.png)

The **Code** column has the file and line in your code that made the call. If every call goes through one helper, that line would be the same on each row, so the list shows the one that called the helper. Click it in the detail pane for the way there, up to five lines, with the innermost first:

```
lib/api.ts:6      getJson
lib/user.ts:7     getUser
app/page.tsx:12   Page
```

In a Django app that would be `shop/api.py:6`, `shop/users.py:7` and `shop/views.py:12`.

Click a line to copy it as `lib/user.ts:7:17`, which the "go to file" box of VS Code and JetBrains IDEs takes. `from:lib/user.ts` in the filter box finds every call made from that file, `from:getUser` those made in that function. The full path that your editor copies works too, and finds that one file only.

**TypeScript and bundlers.** netbridge reads source maps, so you see the lines of your `.ts` and `.tsx` files. That covers `next dev` from Next.js 13 to 16, Vite, tsx, ts-node, esbuild and `tsc`, and packages next to the app in a monorepo. With `tsc` and swc-node, turn on `sourceMap` in the tsconfig. Code that was compiled without a map shows its line in the compiled file.

Under `next start` a call has its line if the build made source maps for your server code. Next.js 16 makes them with Turbopack, its default bundler. For a webpack build, the default in older versions, set `experimental: { serverSourceMaps: true }` in `next.config.js`.

Sometimes your code isn't on the stack when a call is made. A telemetry exporter runs on a timer of its own, so the list names the package. On Node, the Stripe and Anthropic SDKs send from a later tick and show up the same way. superagent, got and Connect's client for Node do that too, and their calls have no line. Neither has a request that an undici `Pool` held back until one of its connections was free.

## Filtering

The filter box works like the one in the Chrome DevTools network panel. Terms separated by spaces must all match, case doesn't matter, and the filter survives a reload.

| Term | Shows requests that |
|---|---|
| `order_id` | contain it in the url, method, status, headers, error message or a text body |
| `-order_id` | don't contain it. A leading `-` turns any term into an exclusion |
| `url:/api/` | contain it in the url |
| `host:localhost:4318` | go to that host (port included). `domain:` works too |
| `host:=localhost:80` | go to exactly that host, so not to `localhost:8080`. A `=` after `host:`, `url:`, `path:`, `from:` or `op:` compares the whole value. `path:=/orders` finds `/orders?page=2` too, `path:=/orders?page=2` only that query |
| `path:/v1/` | contain it in the path or query string |
| `method:post` | use that method |
| `status:404` `status:4xx` | got that status (`x` is any digit). `status:error` and `status:pending` match failed and in-flight requests, `status:not_found` a gRPC call that ended with this code |
| `source:http` | came from that source: `fetch`, `http`, `http2`, `grpc`, `undici`, `cache` (answered by Next.js), `inbound` (requests your server received) or `replay` |
| `from:lib/user.ts` `from:page.tsx:12` `from:getUser` | were made from that file, line or function. Every line in the detail pane counts, not only the one in the list |
| `op:GetUser` `op:mutation` | sent a GraphQL operation with that name or type. `operation:` works too |
| `kind:action` | inbound requests of that kind: `page`, `navigation`, `prefetch`, `action` or `api` |

A term with an unknown key is plain text, so you can type `localhost:4318` as it is. While a filter hides something, the counter next to the box reads `3 of 24`, and its tooltip says how many are hidden.

The filter counts for both tabs. In Incoming, a request matches if it or one of its calls does, so `status:503` finds the pages that a 503 was part of. What a `-` turns away has to be missing from the request itself.

In the grouped list, a call that matches brings the request it was made for along. If that request doesn't match itself, its row is dimmed. The counter, **failed** and the export are about the calls; a request there is only their heading. One that failed on its own shows up as `1 failed` next to **Incoming**, as it does when the list isn't grouped. A folded request stays folded and says `1 match` when there is one inside.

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

The time of a call has two parts: waiting for the response headers, then receiving the body. The pane has both next to Received, with the size of the body: `129 ms waiting, 1 ms body, 1.2 KB`. The waterfall draws the wait solid and the body lighter. A long wait means a slow server. A short wait and a long body mean a big or streamed download.

A response whose body is still coming after 100 ms shows up early, with its status and headers, and is complete when the last byte is in. That is what an LLM call looks like while it streams. If the app stops reading before the end, the status says `cut`, the pane says `cut short`, and the body is what had arrived by then. If the app never reads a longer body, the call stays open in the list, as it does on the wire, until the app lets go of it.

For a body that came in pieces, the pane counts them: `24 pieces, 3.4 KB`. Below that line, open from the start for a stream, is a strip with one tick for each piece as it came in. A `text/event-stream` body shows as a list of events. For Anthropic and OpenAI streams netbridge joins the deltas, so you read what the model said first, with the raw events folded below.

## GraphQL

Every GraphQL call goes to the same `/graphql` url, so the list shows the operation instead: `query GetUser`, `mutation AddOrder`, or for a batch the first operation and a count. netbridge reads it from the request body or from `?query=`, persisted queries included. `op:GetUser` in the filter box finds it.

GraphQL servers answer 200 even when an operation fails, and put the failure in an `errors` array. netbridge marks such a call with a red **errors** tag. The pane lists the messages in red on top of Received. Sent has the variables and the query of each operation apart from the JSON around them, which is folded below.

## Tokens

A 401 usually comes down to the token. It has expired, was issued for another audience, or lacks a scope. netbridge decodes the JWTs in a request's headers and has a line for each under Sent, measured against the moment the call went out: `Bearer token, valid for 50 min more at the time of this call`. Click it for the claims, such as `iss`, `aud` and `scope`. One that had expired is a red line on top of Sent. The JWT can be in `Authorization: Bearer …` or `Authorization: DPoP …`, in a `DPoP` proof, or be the whole value of any other header.

This works with redaction on. The header value stays `«redacted»`. netbridge keeps the token's header and claims but never the signature, so nobody can replay a captured token. JWTs in a response body, such as a token endpoint's `access_token` and `id_token`, are under Received. netbridge decodes tokens. It doesn't verify them.

## Replay

You can send any captured request again. **Resend** sends it unchanged, **⋯ → Edit and resend…** lets you change method, url, headers and body first. The replay shows up in the list as a new `replay` entry that links to the original. netbridge sends it, not your app. Agents do the same through `POST /api/resend`.

A replay goes out over HTTP/2 if the original did. What can differ:

- It leaves out header values that were redacted (`«redacted»`). Paste the real ones in the editor to send them.
- netbridge works out computed headers such as `host` and `content-length` again.
- It doesn't follow redirects, so a 302 shows as a 302.
- gRPC calls can't be sent again. Their **Copy** gives a `grpcurl` command instead.
- Of a body over the capture limit it sends only the part that was kept. Raise `NETBRIDGE_BODY_LIMIT` to replay large uploads.
- A `POST` turned into a `GET` leaves its body behind, unless you give it one.
- netbridge doesn't capture the body of an inbound request. To replay a `POST` your server received, use the API and pass its `body`.
- A signed single-use proof such as DPoP can't be made again, because the key is in your app. Servers usually reject such a replay, and the editor warns you when it sees one.

## The bubble (`--overlay`)

`npx netbridge --overlay next dev` adds a small bubble to the bottom-right corner of your app's pages, much like the Next.js dev indicator. It works for pages that a Node server sends, not yet for those of servers in other languages. It shows how many server calls the page made and whether any failed or repeated. Click it for the waterfall of each request since the page loaded: the page itself, then the API routes and server actions it called. **open in netbridge** leads from there to the full detail.

The count starts over when you go to another page, once that page makes a call. With the app open in several tabs, the API calls and navigations of the others count too, since a request doesn't say which tab sent it.

It's opt-in because it changes your HTML. On a page load, netbridge asks your server for an uncompressed response and appends one `<script>` tag. The bubble is an iframe served by netbridge, so captured data never enters your page's JavaScript. If React re-renders the whole document and drops the bubble, it puts itself back.

If the bubble doesn't show up:

- Reload the page. A tab that was open before netbridge started doesn't have it, and a client-side navigation doesn't add it.
- Check for a `Content-Security-Policy` header. netbridge skips pages that send one.

## DevTools extension (optional)

`extension/` holds a Chrome DevTools panel, for people who'd rather stay inside DevTools. It finds the running netbridge and shows its UI next to the browser's Network tab. With several apps running through netbridge, it shows the one serving the page you're inspecting. See [extension/README.md](../extension/README.md) for install steps.
