# Mocking backends

A mock rule answers a call in place of the backend: with a response of your own, after a delay, or with a network failure. Use it when the backend doesn't exist yet, is down, or won't fail when you need it to. Your code stays as it is. A rule applies from the next call on, also in a dev server that is already running.

The quickest way starts from a captured call. Open it and choose **⋯ → Mock this call…**, and the editor opens with the captured response, for exactly that url. Untick "only this exact url" to match more. **Mock rules** in the ⋯ menu lists the rules, each with a switch to turn it off. While one is on, the top bar has a button for them, too.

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

Mocks work for the HTTP calls that netbridge captures, in any language, in a mobile app or from `curl`. The page of a language names the few clients they don't work for. gRPC calls are captured but not mocked.

On Node, Bun and Deno, mocks work for `fetch` and for the `http` and `https` modules, so also for axios, got, ky and node-fetch. They don't for calls through undici's own API or the `http2` module. A call that Next.js answers from its cache never gets to the rules, so reload with Ctrl+Shift+R after you add one.

A rule made in the UI or over the API takes a few milliseconds to reach a process that has just started. In most languages the first call waits for it. One through Node's `http` module can't, so use `--mocks` for calls that an app on Node makes right at startup. The first calls of a [Flutter](flutter.md) app can be too early as well.
