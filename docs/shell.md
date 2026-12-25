# Shell scripts

netbridge shows the calls that `curl` makes in your scripts.

```bash
npx netbridge ./deploy.sh
npx netbridge bash scripts/smoke-test.sh
npx netbridge make deploy
npx netbridge npm run release
npx netbridge --mocks mocks.json ./deploy.sh
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

A script is often over before you look at the list. `--keep-open` keeps it there until Ctrl+C.

You see each request that `curl` sends, with its headers, both bodies, the status, the time it took and the error if it failed. That includes redirects, uploads, HTTP/2 and calls through a proxy. Mock rules apply.

The line of the script is a guess. A shell doesn't tell which line it is at, so netbridge looks for the `curl` in the script that goes best with the arguments. If two go equally well, you only get the file.

## What it needs

- Linux on x64 or arm64, with glibc.
- A C compiler that goes by the name `cc`, with the headers of glibc. The first time, netbridge compiles a small library and keeps it in `~/.cache/netbridge`. That takes a second or two.
- A `curl` that uses the libcurl of the system, as in Debian and Ubuntu.

Where one of these is missing, the script runs as always and the list stays empty. With `NETBRIDGE_DEBUG=1` netbridge says why.

## Limits

- It doesn't work on macOS, on Windows and on Alpine.
- A script that starts `curl` by its full path, as `/usr/bin/curl`, goes past netbridge. So does `sudo curl`, and one that sets a new `PATH`.
- `wget`, HTTPie and other programs are not captured. HTTPie is in Python, and has to be installed for the Python that netbridge finds.
- Calls that a program on Node starts with `spawnSync` or `execSync` are left out. Those of npm scripts are there.
- With `--doh-url` and a libcurl older than 8.4, only mocked calls show up.
- In a script with a lot of `curl` in it, you may only get the file and not the line.
- `which curl` names a file of netbridge.
- A mocked redirect is not followed. With `curl -Z`, a rule with a delay holds up the calls next to it too.
- Each `curl` takes a few milliseconds longer. If netbridge hangs, one can take up to four seconds longer.
