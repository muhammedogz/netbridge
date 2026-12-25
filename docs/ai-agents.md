# AI agents

A coding agent that debugs your server usually guesses what went over the wire. netbridge gives it the captured traffic, in four ways.

**The skill.** [skills/netbridge](../skills/netbridge/SKILL.md) teaches an agent how to run the app through netbridge, isolate one action, read its entries, mock a backend, and spot waterfalls and repeated calls. Install it with the [skills CLI](https://github.com/vercel-labs/skills), or copy `skills/netbridge/` into your agent's skills folder (`~/.claude/skills/` for Claude Code):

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
| `get_call_tree` | the calls of one inbound request with timing, repeats and sequential steps |
| `resend_request` | re-sends a capture, optionally edited |
| `clear_requests` | empties the buffer before the agent triggers something |
| `list_mocks`, `set_mock`, `delete_mock` | stub a backend while the agent works |

It finds the running collector on ports 4499 to 4518. With several running, it takes the one started in the agent's directory or closest to it, and names the others. The tools that change something (`resend_request`, `clear_requests`, `set_mock`, `delete_mock`) don't touch an app from an unrelated directory unless the agent passes its `port`. Set `NETBRIDGE_PORT` in its environment to pin one. It speaks the 2026-07-28 version of MCP as well as the older ones.

**The briefing.** **Connect an AI agent** in the ⋯ menu has the MCP command for Claude Code and a config block for Cursor, Claude Desktop and other clients. Its **copy briefing** button is for agents without MCP. It copies a short text that lists the endpoints below, with a curl example, and explains how to read an entry. Paste it into the chat and the agent can read your traffic on its own.

**The AI prompt.** **Copy for agent** in the **⋯** menu of an open call copies the whole call, the lines of code that made it, and a task that fits how it ended. For a network failure it asks for the cause of the connection error, for a 5xx for the failure detail in the response. For a 4xx it asks what the server objected to and for a corrected request, for a success for an explanation and a review.

The endpoints, all on `127.0.0.1`:

| Endpoint | Returns |
|---|---|
| `GET /api/requests` | every captured request as a JSON array, with headers, full bodies, timing, source lines (`stack`) and errors. Optional query: `q=<text>` (in the url, headers, bodies or error), `parent=<id>` (the calls one inbound request made), `source=`, `since=<epoch ms>` (changed since then, or still running), `limit=<newest n>`, `summary=1` (no headers or bodies) |
| `GET /api/requests/<id>` | one entry |
| `GET /api/health` | `{ app: "netbridge", version, requests, now, ports, unseen, cwd, command }`, so scripts can find a running collector. `now` is its clock, `ports` are the ones the app listens on, `unseen` names the HTTP clients that the app uses but netbridge can't see, and `cwd` and `command` say what was started where |
| `GET /events` | SSE stream: the mock rules (`mocks`), the capture so far in one or more `snapshot` events, then live capture events |
| `POST /api/clear` | empties the capture buffer |
| `POST /api/resend` | re-sends a captured request. `{"id"}` sends it as it was; add `method`, `url`, `headers` or `body` to edit it first. `headers` go on top of the captured ones: `null` leaves one out, and `"replaceHeaders": true` sends only yours. `"body": null` sends none. A Unix socket has to be one that a captured call went to. Needs `content-type: application/json`. Returns the finished replay entry |
| `GET /api/mocks` | the mock rules |
| `POST /api/mocks` | adds a rule, or replaces the one with the same `id`. `PUT` replaces the whole list. Needs `content-type: application/json` |
| `DELETE /api/mocks/<id>` | removes a rule |
