# What other tools show of a Next.js server

The README has [a line for each alternative](../README.md#why-not-). This page has the details for two of them: [node-network-devtools](https://github.com/GrinZero/node-network-devtools), and the network inspection built into Node. Both show a server's calls in Chrome's Network panel.

Everything here was tried on 23 December 2026 with Next.js 14.2.35, 15.5.31 and 16.5.3, axios 1.23.0, Chrome 159 and Node 24.24.0 (22.24.0 for `nnd dev` on Next.js 14), on Linux (WSL2). This page is in netbridge's repo, so don't take its word for it: [the steps](#try-it-yourself) are short.

## Which calls show up

The test app has a page that calls its backend three times, twice with `fetch` and once with axios, and an API route that calls it once with `fetch`. A tool that misses nothing shows 4 calls. The first number is right after `next dev` started. The second is the same visit after `app/page.js` was saved.

| | Next.js 14 | Next.js 15 | Next.js 16 |
|---|---|---|---|
| node-network-devtools 2.0.0, `register()` | 4, then 4 | 4, then **1** | 4, then **1** |
| node-network-devtools 1.0.30, `register()` | 4, then 4 | 4, then **1** | 4, then **1** |
| node-network-devtools 2.0.0, `nnd dev` | 0 | 0 | 0 |
| Node's `--experimental-network-inspection` | 4, then 4 | 4, then 4 | 4, then 4 |
| netbridge 0.8.0 | 4, then 4 | 4, then 4 | 4, then 4 |

## Calls that disappear when you save a file

If you tried node-network-devtools with Next.js 15 or 16 and calls were missing, this is probably why. Right after the start, the list is complete:

![The Network panel lists four calls: page-fetch-post, page-fetch-get, page-axios-get and route-fetch-get](other-tools/register-start.png)

Save a file and open the same page again. The backend gets the same four calls, but the panel shows only the axios one:

![The Network panel after the save. Only page-axios-get is left](other-tools/register-after-save.png)

The next visit looks the same. A restart of `next dev` brings the calls back, until you save again. It happens with webpack and with Turbopack.

`register()` replaces `globalThis.fetch` with a `fetch` that reports each call. The dev server of Next.js 15 and 16 remembers the `fetch` it started with and [puts that one back](https://github.com/vercel/next.js/blob/v16.5.3/packages/next/src/server/lib/router-server.ts#L204-L222) on a hot reload. The reporting one is gone, and nothing calls `register()` again. axios uses Node's `http` module, which Next.js leaves alone.

There are two ways around it.

With 2.0.0, start Next.js with [Node's flag](#nodes---experimental-network-inspection) and leave `register()` where it is. The tool then takes the calls from Node and doesn't replace `fetch`. Its README says this needs Node 24.7 or later.

```bash
node --experimental-network-inspection node_modules/next/dist/bin/next dev
```

All four calls stay after a save, on Next.js 14, 15 and 16. The price is that you see what Node reports, so no request bodies, and compressed responses.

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

## What you can read about a call

The backend compressed its responses with gzip, as most do.

| | node-network-devtools 2.0.0, `register()` | node-network-devtools 1.0.30 | Node's flag | netbridge 0.8.0 |
|---|---|---|---|---|
| Address | yes | without the port for axios: `http://127.0.0.1/page-axios-get` | yes | yes |
| Request body | yes | yes | no | yes |
| Response body, `fetch` | yes | yes | compressed bytes | yes |
| Response body, axios | compressed bytes | yes | compressed bytes | yes |
| Line of code, `fetch` | the line in the compiled file on Next.js 14 and 15, none on 16 | none | the line in your file on Next.js 14. Mostly files of Node and Next.js on 15, only those on 16 | the line in your file |
| Line of code, axios | the line in the compiled file | the line in the compiled file | the line in your file | the line in your file |
| Page or route that made the call | no | no | no | yes |

Compressed bytes look like this. It's the axios call in node-network-devtools 2.0.0:

![The Response tab of page-axios-get shows one line of unreadable characters](other-tools/register-axios-response.png)

## node-network-devtools 2.0.0

Its README starts with `nnd dev`, which needs no change in your code. It takes a file, not a command, so for Next.js you give it the path of the `next` program:

```bash
npx nnd dev --no-wait node_modules/next/dist/bin/next -- dev
```

The app runs, and the panel stays empty however often you load the page:

![The Network panel is empty and says "Currently recording network activity"](other-tools/nnd-dev.png)

Next.js runs its server in a second process, and the tool looks at the first. With a plain Node app, `nnd dev app.js` lists the calls with the right lines of code. Request bodies are missing there, and response bodies arrive compressed.

So Next.js needs `register()`, in `instrumentation.ts`. It opens a DevTools window of its own. The list has two extra rows, `list` and a WebSocket with a long id. Those are calls of the tool itself.

`nnd dev` prints an address to paste into Chrome. If Chrome answers `ERR_INVALID_URL`, open DevTools once with F12 and paste the address again. Chrome 127, 132 and 159 all refuse it until DevTools has been used once since the browser started. It isn't special to this tool. The `devtools://` address that Node gives out for its inspector is refused too.

## node-network-devtools 1.x

Most downloads are still 1.x. In the week before this was written, npm counted 8,180 of 1.0.29 and 1.0.30, and 752 of 2.0.0. 1.x has only `register()`. Every version was tried with Next.js 16, right after the start:

| Version | Published | Shows |
|---|---|---|
| 1.0.0 to 1.0.3 | June 2024 | the axios call only |
| 1.0.4 to 1.0.23 | June to December 2024 | all four |
| 1.0.24, 1.0.25, 1.0.27, 1.0.28 | December 2024 to June 2025 | all four, but the response body of a `fetch` is empty |
| 1.0.26 | April 2025 | nothing. [Someone reported it](https://github.com/GrinZero/node-network-devtools/issues/40), and 1.0.27 has the fix |
| 1.0.29, 1.0.30 | August 2025 and April 2026 | all four |

Up to 1.0.4 it loads with `require` only, not with `import`.

1.x can't open its window in a current Chrome. It starts Chrome with `--remote-debugging-port`, and [Chrome 136 and later](https://developer.chrome.com/blog/remote-debugging-port) ignore that for your normal profile. You get a new tab and nothing else. Paste the address yourself:

```
devtools://devtools/bundled/inspector.html?ws=127.0.0.1:5271
```

Most of that window is an empty page preview, and the Network tab hides behind `»`. "Toggle screencast" at the top left closes the preview.

## Node's `--experimental-network-inspection`

This is Node's own way to fill the Network panel, with nothing to install. Node doesn't take the flag in `NODE_OPTIONS`, so you have to start Next.js through `node`. With Next.js 16.1 and later:

```bash
node --experimental-network-inspection node_modules/next/dist/bin/next dev --inspect
```

Open `chrome://inspect` in Chrome, click "inspect" under the Next.js process and go to the Network tab:

![The Network panel of Node's DevTools lists the same four calls. The Initiator column says page.js:6 for the axios call and node:inspector for the others](other-tools/node-flag.png)

Next.js 14 and 15 have no `next dev --inspect`. Use this instead:

```bash
NODE_OPTIONS=--inspect node --experimental-network-inspection node_modules/next/dist/bin/next dev
```

Next.js runs its server in a second process, and that one gets port 9230. Chrome doesn't look there by default, so add `localhost:9230` under "Configure..." first. `node --inspect --experimental-network-inspection ...` doesn't work with these versions. Both processes want port 9229, and the server is the one that doesn't get it.

The calls stay after a save. Request bodies don't arrive, and response bodies arrive as the server sent them, so usually compressed. On Node 22 the response body of a `fetch` is empty.

## netbridge

The same app after the same save, started with `npx netbridge -- next dev`:

![netbridge lists the page with its three calls and the API route with its one. The open call shows the lines lib/user.js:2 and app/page.js:5 and the JSON it got back](other-tools/netbridge.png)

## Try it yourself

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

## Not tried

- Chrome on Windows and macOS.
- The Pages Router.
- WebSocket frames and HTTP/2. The README of node-network-devtools 2.0.0 lists both, and netbridge shows neither.
- Saving other files than `app/page.js`.
- Versions of 1.x other than 1.0.30 after a save.
