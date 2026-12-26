# On a dev or test server

netbridge is made for your own machine. With `--shared` you can also run it on a server that your team shares, such as a dev or test environment. Keep it out of production: [here is why](#not-for-production).

This way of running netbridge is new and little tried. It has its tests, but no team has used it on a server for long. If something is missing on yours, [open an issue](https://github.com/muhammedogz/netbridge/issues).

```bash
NETBRIDGE_PASSWORD='a long password' npx netbridge --shared node server.js
```

This is what the flag changes:

- **It asks for a password.** The browser asks for it when you open the UI. The user name can be anything. The password has to have at least 12 characters, and your app doesn't get to see it.
- **It is read-only.** Nobody can resend a call, edit mock rules or clear the list for the others. Rules from a `--mocks` file still apply.
- **It hides secrets** in urls, headers, bodies and errors, before it stores them. See [what it hides](#what-it-hides).

Without `--shared` nothing of this happens. On your own machine you see urls and bodies as they are.

## Getting to the UI

The UI listens on `127.0.0.1` of the server. There are three ways to get there.

**A tunnel.** This is the simplest one, and nothing is open to the network. Then open http://localhost:4499.

```bash
ssh -L 4499:localhost:4499 my-server
kubectl port-forward deploy/my-app 4499
```

**A proxy with HTTPS and your own login**, on the same machine or as a sidecar in the same pod. Give the UI a host name of its own, as it doesn't work under a path such as `/netbridge`. The proxy can send the password along, so that people only log in once. For nginx:

```nginx
location / {
  # your login goes here, such as auth_request
  proxy_pass http://127.0.0.1:4499;
  proxy_set_header Authorization "Basic <base64 of any-name:password>";
}
```

**An open port.** `--host 0.0.0.0` lets other machines in, which a container needs for `-p`. The connection has no encryption, so use it only in a private network or with an HTTPS proxy in front.

```dockerfile
CMD ["npx", "netbridge", "--shared", "--host", "0.0.0.0", "node", "server.js"]
```

```bash
docker run -e NETBRIDGE_PASSWORD -p 4499:4499 -p 3000:3000 my-app
```

Install netbridge in the image (`npm install netbridge`), so that it isn't downloaded at each start.

## What it hides

Values that stand behind the name of a secret read `«redacted»`: `password`, `access_token`, `apiKey`, `client_secret`, `X-Amz-Signature`, `sessionId`, `otp`, `cvv` and the like. That works in JSON, forms, XML, GraphQL and plain text. It also hides JWTs, bearer tokens and passwords in urls such as `postgres://user:password@host`. `NETBRIDGE_REDACT=0` doesn't turn it off.

It goes by names, so it can't find everything:

- A secret under another name stays readable, and so does one in the path of a url, as in a Slack webhook.
- Personal data stays: names, addresses, emails, the claims of a JWT. Use it with test data, or with people who may see the real data.
- Binary bodies, images included, are left out, since netbridge can't look for secrets in them.

## Agents

The [MCP server](ai-agents.md) reads a shared netbridge through a tunnel. Put the password into its environment:

```bash
claude mcp add netbridge -e NETBRIDGE_PASSWORD='a long password' -- npx -y netbridge mcp
```

With `curl` it is `curl -u "me:$NETBRIDGE_PASSWORD" http://localhost:4499/api/requests`.

## Good to know

- Each copy of your app has a netbridge of its own, with its own list. With several replicas, open the one you need, or run one.
- The list has the last 4000 requests and lives in memory. A restart empties it.
- Everyone has the same password, and netbridge doesn't log who looked. Nothing slows down somebody who guesses, so make it long.
- [Go](go.md) and [Rust](rust.md) programs have to be built under netbridge. One that was built before shows no calls.
- What netbridge costs your app was measured on a laptop, and not on a server. On the laptop a route that makes two calls answered about 1 ms later. [What it costs your app](development.md#what-it-costs-your-app) has more.

## Not for production

- It copies every body and works on each call, which costs CPU and memory. There is no sampling.
- In a container netbridge is the main process. If it dies, the container ends.
- Real users' data would be readable by everyone with the password.

For production, use a tool that is built for it, such as OpenTelemetry with a backend of your choice.
