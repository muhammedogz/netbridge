# Bun and Deno

```bash
npx netbridge bun --hot server.ts
npx netbridge deno run --allow-net server.ts
```

An app on Bun (1.2.15 or later) or Deno (2.6.7 or later) shows up like one on Node. You see its calls with their bodies and lines, grouped under the request they were made for, and mock rules apply. The server can be `Bun.serve()`, `Deno.serve()` or one of `node:http`, which covers Hono, Elysia, Koa, Fastify and Next.js.

A few things are different there:

- `deno serve` loads no preload, so netbridge doesn't see it. Start the same file with `DENO_AUTO_SERVE=1 deno run`, or call `Deno.serve()` yourself.
- Deno needs `--allow-net`. If you allow only some hosts, netbridge prints the one to add, such as `--allow-net=127.0.0.1:4499`.
- On Deno, calls made in a `Worker` don't show up. Those of child processes do.
- Calls of a program that `bun build --compile` made don't show up.
- Up to version 1.4, Bun runs code of its own in place of the packages node-fetch and undici. Calls through these two and through `Bun.fetch()` show up from Bun 1.5 on.
- On Bun, calls through ky have no line. A request counts as done once your handler has answered it, also when the body is still on its way out.
- For compiled code, netbridge reads source maps from Bun 1.3 and Deno 2.8 on. Code that Vite runs on the server shows its file without a line.
- On Windows, a Turborepo that has Bun as its package manager needs `"globalPassThroughEnv": ["BUN_INSPECT_PRELOAD"]` in its `turbo.json`, or its apps on Bun don't show up.
- `--overlay` adds its bubble to the pages of `node:http` servers only.
