# C and C++

netbridge shows the calls that a program makes with libcurl.

```bash
npx netbridge ./build/my-server
npx netbridge ./import --all
npx netbridge --mocks mocks.json ./build/my-server
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

Start the program itself, not a script or `make run`. netbridge only gets into the program that it starts.

You see each request, with its headers, both bodies, the status, the time it took and the error if it failed. Both the easy and the multi interface work. Mock rules apply. You don't need to build your program again.

## What it needs

- Linux on x64 or arm64, with glibc.
- A program that is linked to `libcurl.so`.
- A C compiler that goes by the name `cc`, with the headers of glibc. The first time, netbridge compiles a small library and keeps it in `~/.cache/netbridge`. That takes a second or two.

Where one of these is missing, the program runs as always and the list stays empty. With `NETBRIDGE_DEBUG=1` netbridge says why.

## Limits

- It doesn't work on macOS, on Windows and on Alpine.
- A program that has libcurl built in, or that loads it later with `dlopen`, is not captured.
- Clients without libcurl are not captured: cpp-httplib, Boost.Beast, Poco, Qt, cpprestsdk and gRPC.
- A program built with a sanitizer runs without netbridge. So does one under gdb or Valgrind.
- You see which program made a call, but not the line. The function is there if the program has its name, as with `-rdynamic`.
- Calls of a server are not put under the request that they were made for.
- A mock rule with a delay stops the thread that the call is made on. In a program with one event loop everything waits.
- A mocked redirect is not followed.
- Responses that a server pushes over HTTP/2 are left out, and so are connections made with `CURLOPT_CONNECT_ONLY`.
- With DNS over HTTPS and a libcurl older than 8.4, only mocked calls show up.
- Programs that yours starts are left out. A `fork()` that goes on in the same program is not.
