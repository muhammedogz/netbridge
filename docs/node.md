# Node.js and Next.js

```bash
npx netbridge -- next dev
npx netbridge -- pnpm dev                 # NestJS, Express, Fastify, anything
npx netbridge -- node server.js
npx netbridge -- turbo run dev            # a monorepo, in Turborepo's strict env mode too
npx netbridge --keep-open -- node import.js   # a script: keep the UI up after it ends
```

This works from Node 18 on. netbridge captures native `fetch`, ky, axios, got, superagent and node-fetch, and also undici's own API. Response bodies of the latter need undici 7 or later. Calls over [HTTP/2 and gRPC](grpc.md) are in the list too.

netbridge covers every process that the command starts: a server that a watcher restarts, children from `fork()` and `spawn('node')`, the workers of a cluster, and on Node and Bun also worker threads. Their calls all go to one list. If one command starts your Next.js app and the Rails API behind it, you see the calls of both.

## With your framework

Put `netbridge --` in front of the command that starts your app for development. Each of these was tested with the version named here. After a change to your code the reloaded app stays in the list.

| Framework | Command |
|---|---|
| Next.js 16, App Router and Pages Router | `npx netbridge -- next dev` |
| NestJS 12 | `npx netbridge -- nest start --watch` |
| Express 5, Fastify 5 | `npx netbridge -- node --watch server.js` |
| Hono 5 on Node | `npx netbridge -- tsx watch index.ts` |
| Nuxt 4 | `npx netbridge -- nuxt dev` |
| SvelteKit 2 and 3, TanStack Start 1 | `npx netbridge -- vite dev` |
| React Router 7 and 8 in framework mode | `npx netbridge -- react-router dev` |
| Astro 7 | `npx netbridge -- astro dev` |

- The list has the calls that the server makes, in route handlers, loaders, server functions and pages that it renders. Calls that the browser makes are in its DevTools.
- Next.js also asks the npm registry about newer versions of itself, and that call is in the list too. `--exclude registry.npmjs.org` hides it.
- With SvelteKit 2 and React Router 7 a call shows its file without a line, as Vite keeps the source maps to itself there. `NODE_OPTIONS=--enable-source-maps npx netbridge -- vite dev` brings the lines back.
- When a coding agent runs `astro dev`, Astro moves the server to the background and the command ends, and netbridge with it. The agent has to run `netbridge -- astro dev --ignore-lock`.

## Your own NODE_OPTIONS

netbridge reaches your app through an option in `NODE_OPTIONS`. Your script may set that variable itself, as `NODE_OPTIONS=--inspect next dev` does, and netbridge adds its option to the new value. That works in a script run by npm, pnpm, Yarn, cross-env or another program on Node. On Linux and macOS it also works in a script, a Makefile or a shell file that netbridge starts directly, as in `netbridge -- bun run dev` or `netbridge -- make dev`. It doesn't in one that npm starts, nor under `deno task`, and the list stays empty. There, add to the variable instead of replacing it:

```bash
NODE_OPTIONS="$NODE_OPTIONS --inspect" next dev
```

## What the Next.js cache answered

Next.js looks into its cache before it sends a `fetch`. A call it answers from there never leaves your server, and no proxy can show it to you. netbridge lists it in grey, with the response your code was given:

- **cached** means Next.js had the answer. The tooltip and the detail pane say why, such as `revalidate: 60` or `force-cache`.
- **shared** means an equal call of the same render went out, and this one got the same response or the same error.

Neither counts as a repeat or a step. `source:cache` shows only these calls and `-source:cache` hides them.

If you expect a call and it says **cached**, your page may be showing an old answer. Reload with Ctrl+Shift+R (Cmd+Shift+R on a Mac), and the dev server sends every `fetch` again. If you expect **cached** and the call goes out on each reload, its options don't cache it, or the browser's DevTools are open with "Disable cache" ticked. Next.js takes that for a hard reload.

When the time in `revalidate` is over, Next.js answers from the cache once more and fetches a new copy in the background. You see both, the first as **cached** and the second as a normal call.

A function under `'use cache'` or `unstable_cache` doesn't run while its result is cached. Then no `fetch` is made, and there is nothing to list.

Under `next start`, Next.js 14 and later don't note why they cached a call. netbridge then takes the reason from the options of the call, so a call that is cached by a setting of its page has none.

## Limits

- Next.js runs Edge middleware and Edge functions in a sandbox. netbridge lists the calls they send, but not the lines they came from, nor the calls that the cache answered. Mock rules don't apply to them, and up to Next.js 14 their bodies are missing.
- A `fetch` that MSW or nock answers inside your app never gets to netbridge.
- Calls through undici's own API (`undici.request()`, `Client`, `Pool`) get response bodies with undici 7 or later. Older versions report headers, status and timing only. Mock rules don't apply to them.
- A child process or worker thread that your code starts with an `env` of its own is captured only if that `env` includes what's in `process.env`.
