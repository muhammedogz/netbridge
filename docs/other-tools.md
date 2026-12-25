# How it compares to other tools

| Alternative | The catch |
|---|---|
| Browser DevTools | Shows what the browser sends. Server-side traffic never touches the browser. |
| [Next.js Request Insights](https://nextjs.org/docs/app/guides/request-insights) | Next.js 16.5 and later, experimental. It lists the `fetch` calls of each request with url, cache status and duration. It has no headers or bodies, hides query strings, and leaves out axios and other `http` clients. |
| Node `--experimental-network-inspection` | Shows the calls of one process in Chrome, through `chrome://inspect`. Node refuses the flag in `NODE_OPTIONS`, so you can't add it to `npm run dev` or `next dev`, only to a `node` command, which for Next.js is [a long one](#with-nextjs). For a child process or the workers of a cluster you add ports in Chrome by hand. There are no request bodies. Response bodies arrive still compressed, or empty for `fetch` on Node 22. The list doesn't say which request of your server led to a call. |
| [node-network-devtools](https://github.com/GrinZero/node-network-devtools) | Shows the calls of a Node app in Chrome's Network panel, with HAR export and replay. `nnd dev` takes a file (`src/app.js`), not any command, and opens a tab for each process. It has no request bodies and misses the calls of worker threads and of `spawn('node')`. The other way is to call `register()` in the code of each process. With that, on Next.js 15 and 16, the `fetch` calls disappear from the panel once you save a file. The list is flat, without the page render or route behind each call. |
| OpenTelemetry | Spans carry metadata, never bodies. You have to set up instrumentation and run a local trace backend. |
| HTTP Toolkit / mitmproxy / Charles / Proxyman | You install an app and trust its CA certificate in each language your code runs on, or turn the check off. Not every client uses `HTTP_PROXY`: Node ignores it unless you also set `NODE_USE_ENV_PROXY=1` (HTTP Toolkit sets Node up for you). A proxy can't tell which page render a call was made for. |
| `console.log`, `print` | You always forget one, and it's gone on the next request. |

## What other tools show of a Node app

This part looks closer at two of them: [node-network-devtools](https://github.com/GrinZero/node-network-devtools), and Node's own flag `--experimental-network-inspection`. Both show an app's calls in Chrome's Network panel.

Everything here was tried on 23 and 24 December 2026 with Chrome 159 on Linux (WSL2). The plain Node apps ran on Node 24.24.0, the Next.js app on 14.2.35, 15.5.31 and 16.5.3. This page is in netbridge's repo, so don't take its word for it: [the steps](#try-it-yourself) are short.

### Which processes they see

`npm run dev` is rarely one process. A watcher restarts the server, a framework runs it in a child, and jobs run in worker threads or in scripts of their own.

The test app makes 12 calls: `fetch` with a GET, a POST and a `Request` object, axios with a GET and a POST, and one each with `http.get`, got, ky, node-fetch, undici's `request`, `http2` and a WebSocket. The table says how many of the 12 each tool lists.

| Who makes the calls | Node's flag | node-network-devtools 2.0.0, `nnd dev --open` | node-network-devtools 2.0.0, `register()` | netbridge |
|---|---|---|---|---|
| A server, with `http` or Express | 12 | 12 | 10 | 12 |
| The server after a watcher restarted it | 12 | 12, in a new tab | 10, in a new tab | 12 |
| A script that ends | 12 with `--inspect-wait` | 12 | 0 | 12 |
| A child from `fork()` | 0, or 12 once you [add its port](#nodes---experimental-network-inspection) | 12, in a tab of its own | 0, or 10 if the child calls `register()` too | 12 |
| The workers of a cluster | 0, or 12 once you [add their ports](#nodes---experimental-network-inspection) | 12, in a tab for each | 10, in a tab for each | 12 |
| A child from `spawn('node')` | 0 | 0 | 0, or 10 if the child calls `register()` too | 12 |
| A worker thread | 0, or 12 with [one more flag](#nodes---experimental-network-inspection) | 0 | 0, or 10 if the thread calls `register()` too | 12 |

`register()` misses the HTTP/2 call and undici's. netbridge up to 0.9.0 misses the HTTP/2 call too.

Node's flag and node-network-devtools 2.0.0 show one process at a time, so you go from tab to tab. netbridge loads through `NODE_OPTIONS`, which a child process gets from its parent, and puts everything into one list:

![netbridge lists a request to /orders/7 with its two calls, and below it one call each from jobs/send-mail.mjs, jobs/print-label.mjs and jobs/update-stats.mjs](other-tools/one-list.png)

The server made the two calls under `/orders/7`. The three below come from a child started with `fork()`, one started with `spawn('node')`, and a worker thread. They stand on their own, because netbridge can only say which request led to a call if the process that received the request also made the call.

### What you can read about a call

The backend compressed its responses with gzip, as most do.

| | Node's flag and `nnd dev` | `register()` | netbridge |
|---|---|---|---|
| Request body | no | yes, but not that of a `Request` object | yes |
| Response body | as it was sent, so usually compressed. On Node 22, nothing for `fetch` | yes, but compressed for axios | yes |
| Line of code | yes, but a file of Node for got and ky | one line too low for `fetch` and `http.get`, none for the others | yes, but none for got |
| Request that led to the call | no | no | yes, within one process |
| HTTP/2 | yes | no | yes |
| WebSocket | that it was opened | the handshake and the messages | the handshake |

A compressed body looks like this. It's a call through axios in node-network-devtools 2.0.0:

![The Response tab of page-axios-get shows one line of unreadable characters](other-tools/register-axios-response.png)

### Next.js

The test app has a page that calls its backend three times, twice with `fetch` and once with axios, and an API route that calls it once with `fetch`. A tool that misses nothing shows 4 calls. The first number is right after `next dev` started. The second is the same visit after `app/page.js` was saved.

| | Next.js 14 | Next.js 15 | Next.js 16 |
|---|---|---|---|
| Node's flag | 4, then 4 | 4, then 4 | 4, then 4 |
| node-network-devtools 2.0.0, `nnd dev --open` | doesn't start | 4, then 4 | 4, then 4 |
| node-network-devtools 2.0.0, `register()` | 4, then 4 | 4, then **1** | 4, then **1** |
| node-network-devtools 1.0.30, `register()` | 4, then 4 | 4, then **1** | 4, then **1** |
| netbridge 0.8.0 | 4, then 4 | 4, then 4 | 4, then 4 |

The line of code gets lost more often here, because Next.js compiles your files and wraps `fetch`:

| | Node's flag | `nnd dev` | `register()` 2.0.0 | netbridge |
|---|---|---|---|---|
| `fetch` | in your file on Next.js 14. Mostly files of Node and Next.js on 15, only those on 16 | only files of Next.js | in the compiled file on 14 and 15, none on 16 | in your file |
| axios | in your file | in your file on 15, in the compiled file on 16 | in the compiled file | in your file |

#### Calls that disappear when you save a file

If you tried `register()` with Next.js 15 or 16 and calls were missing, this is probably why. Right after the start, the list is complete:

![The Network panel lists four calls: page-fetch-post, page-fetch-get, page-axios-get and route-fetch-get](other-tools/register-start.png)

Save a file and open the same page again. The backend gets the same four calls, but the panel shows only the axios one:

![The Network panel after the save. Only page-axios-get is left](other-tools/register-after-save.png)

The next visit looks the same. A restart of `next dev` brings the calls back, until you save again. It happens with webpack and with Turbopack.

`register()` replaces `globalThis.fetch` with a `fetch` that reports each call. The dev server of Next.js 15 and 16 remembers the `fetch` it started with and [puts that one back](https://github.com/vercel/next.js/blob/v16.5.3/packages/next/src/server/lib/router-server.ts#L204-L222) on a hot reload. The reporting one is gone, and nothing calls `register()` again. axios uses Node's `http` module, which Next.js leaves alone.

There are two ways around it.

With 2.0.0 on Node 24, take `register()` out and start Next.js with [`nnd dev`](#node-network-devtools-200). It takes the calls from Node and leaves `fetch` alone. The price is that you see what Node reports, so no request bodies, and compressed responses.

With 1.x, or to keep the bodies, load the tool before Next.js. Take `register()` out of `instrumentation.ts` and put this file next to your `package.json`:

```js
// nnd.cjs
if (/start-server/.test(process.argv[1] ?? '')) {
  require('node-network-devtools').register();
}
```

```bash
NODE_OPTIONS="--require ./nnd.cjs" npx next dev
```

That was tried with 2.0.0 on Next.js 15 and 16, and with 1.0.30 on 16. Keep the `if`. Without it, the helper process of 2.0.0 loads the file too and starts a helper of its own, which does the same. One test run had more than 60 of them.

netbridge doesn't have the problem because it also loads before Next.js. The `fetch` that Next.js puts back is netbridge's.

### node-network-devtools 2.0.0

`nnd dev` needs no change in your code. You give it a file, not a command:

```bash
npx nnd dev --open src/app.js
```

It starts the app with Node's flag and opens a Chrome window with a tab for each process. `--watch` restarts the app when you save, and `--runner tsx` runs TypeScript.

For Next.js the file is the `next` program:

```bash
npx nnd dev --open node_modules/next/dist/bin/next -- dev
```

Two tabs open, because Next.js runs its server in a second process. The tab of the first has none of your calls. This is the other one, with Next.js 16, after two visits and a save in between:

![Chrome with two DevTools tabs. The Network panel of the second lists page-fetch-post, page-fetch-get, page-axios-get and route-fetch-get, twice](other-tools/nnd-dev.png)

The row `bulk` is a call of Next.js, `list` one of the tool.

Leave `--no-wait` out. By default every process waits until DevTools has connected to it, which `--open` does for you. Without `--open`, the tool prints an address for each process, and you paste them all into Chrome. With `--no-wait` it prints only the first address. With Next.js you then look at an empty panel.

A worker thread waits too, but no tab opens for it, so an app that needs its workers hangs. Such an app does need `--no-wait`, and the calls of its workers don't show up.

Its README asks for Node 24.7 or later for all this. On Node 22.24.0, `nnd dev` worked like `register()` and saw only the first process. Next.js 14 doesn't start with `nnd dev` on Node 24. The error is `must be 0 or in range 1024 to 65535`.

`register()` is a call in your code, for Next.js in `instrumentation.ts`. It works with older versions of Node and opens a Chrome window itself. The list has up to three extra rows, `version`, `list` and a WebSocket with a long id. Those are calls of the tool.

If Chrome answers a pasted `devtools://` address with `ERR_INVALID_URL`, open DevTools once with F12 and paste it again. Chrome 127, 132 and 159 all refuse such an address until DevTools has been used once since the browser started.

### node-network-devtools 1.x

Most downloads are still 1.x. In the week before this was written, npm counted 8,180 of 1.0.29 and 1.0.30, and 752 of 2.0.0. 1.x has only `register()`.

From the plain Node server, 1.0.30 lists 7 of the 12 calls. `http.get`, ky, undici, HTTP/2 and the `fetch` with a `Request` object are missing. Processes that all call `register()` share one window.

With Next.js 16, every version was tried right after the start:

| Version | Published | Shows |
|---|---|---|
| 1.0.0 to 1.0.3 | June 2024 | the axios call only |
| 1.0.4 to 1.0.23 | June to December 2024 | all four |
| 1.0.24, 1.0.25, 1.0.27, 1.0.28 | December 2024 to June 2025 | all four, but the response body of a `fetch` is empty |
| 1.0.26 | April 2025 | nothing. [Someone reported it](https://github.com/GrinZero/node-network-devtools/issues/40), and 1.0.27 has the fix |
| 1.0.29, 1.0.30 | August 2025 and April 2026 | all four |

Up to 1.0.4 it loads with `require` only, not with `import`. 1.0.30 shows request and response bodies, those of axios too. Its axios calls lack the port in their address, such as `http://127.0.0.1/page-axios-get`, and its `fetch` calls have no line of code.

1.x can't open its window in a current Chrome. It starts Chrome with `--remote-debugging-port`, and [Chrome 136 and later](https://developer.chrome.com/blog/remote-debugging-port) ignore that for your normal profile. You get a new tab and nothing else. Paste the address yourself:

```
devtools://devtools/bundled/inspector.html?ws=127.0.0.1:5271
```

Most of that window is an empty page preview, and the Network tab hides behind `»`. "Toggle screencast" at the top left closes the preview.

### Node's `--experimental-network-inspection`

This is Node's own way to fill the Network panel, with nothing to install:

```bash
node --inspect --experimental-network-inspection server.js
```

Open `chrome://inspect` in Chrome, click "Open dedicated DevTools for Node" and go to the Network tab:

![The Network panel lists the 12 calls of the test app. The Initiator column has lines such as calls.mjs:7, and node:inspector for got and ky](other-tools/node-app.png)

This window connects again by itself when a watcher restarts the app. The one behind the "inspect" link doesn't. It stays open with the calls of the old process.

What else you may need:

- **A script that ends.** Open the window first, then start the script with `--inspect-wait` instead of `--inspect`.
- **`fork()` and clusters.** With `--inspect` a forked child wants port 9229 as well, doesn't get it, and stays invisible. Start with `--inspect=0`. Every process then takes a free port and prints it. Add each port under "Connection" in the window. If several processes make calls, choose the one to look at under Sources, in the Threads list.
- **Worker threads.** Add `--experimental-worker-inspection`, which Node has since 24.1.
- **`spawn('node')`.** The child gets none of the flags, and Node refuses this one in `NODE_OPTIONS`. You have to write the flags into the `spawn` call.

On Node 24.24.0 and 26.15.1, take care with HTTP/2. If the app reads a response with `setEncoding()` while DevTools is connected, it stops answering, and ends with `Missing dataLength in event` once you close the window. 22.24.0 doesn't have this bug.

#### With Next.js

`next dev` can't take the flag, so you start Next.js through `node`. With Next.js 16.1 and later:

```bash
node --experimental-network-inspection node_modules/next/dist/bin/next dev --inspect
```

In `chrome://inspect`, click "inspect" under the Next.js process:

![The Network panel of Node's DevTools lists the four calls. The Initiator column says page.js:6 for the axios call and node:inspector for the others](other-tools/node-flag.png)

Next.js 14 and 15 have no `next dev --inspect`. Use this instead:

```bash
NODE_OPTIONS=--inspect node --experimental-network-inspection node_modules/next/dist/bin/next dev
```

Next.js runs its server in a second process, and that one gets port 9230. Chrome doesn't look there by default, so add `localhost:9230` under "Configure..." first. `node --inspect --experimental-network-inspection ...` doesn't work with these versions. Both processes want port 9229, and the server is the one that doesn't get it.

### netbridge

You give it a command, whatever it starts:

```bash
npx netbridge npm run dev
```

This is the Next.js app from above after the same save, started with `npx netbridge next dev`:

![netbridge lists the page with its three calls and the API route with its one. The open call shows the lines lib/user.js:2 and app/page.js:5 and the JSON it got back](other-tools/netbridge.png)

### Try it yourself

#### Plain Node

Two files. The server makes one call itself and starts three jobs that make one each:

```js
// app.mjs
import { fork, spawn } from 'node:child_process';
import http from 'node:http';
import { Worker } from 'node:worker_threads';

http
  .createServer(async (req, res) => {
    if (req.url !== '/') return res.end();
    await fetch('https://example.com/?from=server');
    fork('call.mjs', ['fork']);
    spawn('node', ['call.mjs', 'spawn']);
    new Worker('./call.mjs', { argv: ['worker'] });
    res.end('ok');
  })
  .listen(3000);
```

```js
// call.mjs
await fetch(`https://example.com/?from=${process.argv[2]}`);
```

Start it one way after the other, and open `http://localhost:3000` each time:

| Command | Calls you see |
|---|---|
| `node --inspect --experimental-network-inspection app.mjs` | `server`, in the dedicated DevTools |
| `npx -p node-network-devtools@2 nnd dev --open app.mjs` | `server` in one tab, `fork` in another |
| `npx netbridge node app.mjs` | `server`, `fork`, `spawn` and `worker` |

#### `register()` with Next.js

Add node-network-devtools to a Next.js 15 or 16 app that calls `fetch` on the server, and create this file next to `package.json`:

```js
// instrumentation.js
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NODE_ENV === 'development') {
    const { register } = await import('node-network-devtools');
    register();
  }
}
```

1. Run `npx next dev` and open the page. With 1.x, paste the address from above into Chrome. The calls are in the Network panel.
2. Change the page's file and save it.
3. Open the page again.

Next.js 14 reads `instrumentation.js` only with `experimental: { instrumentationHook: true }` in `next.config.js`.

### Not tried

- Chrome on Windows and macOS.
- Bun and Deno.
- The Pages Router of Next.js, and saving other files than `app/page.js`.
- Recording, HAR export, replay and mocks in node-network-devtools.
- Versions of 1.x other than 1.0.30 after a save, or with plain Node.
