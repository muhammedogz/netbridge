# Dart

netbridge shows the HTTP calls that your Dart server or script makes, with headers, bodies, timing and the line of your code. Nothing in your project changes.

```sh
npx netbridge dart run bin/server.dart
npx netbridge dart run
npx netbridge dart run bin/import.dart
npx netbridge --mocks netbridge.mocks.json dart run bin/server.dart
npx netbridge dart_frog dev
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

It needs Dart 2.19 or newer. For apps on a phone see [Flutter](flutter.md).

## What it captures

- All calls that go through the `HttpClient` of `dart:io`. `package:http` and `dio` do.
- Headers, bodies, status, errors and timing. A response that streams grows in the list as it comes in.
- The lines of your code that led to the call.
- The request that your server was handling when it made the call.
- [Mock rules](mocks.md) of all kinds.

## With your framework

| Framework | Command |
|---|---|
| shelf | `npx netbridge dart run bin/server.dart` |
| Dart Frog | `npx netbridge dart_frog dev` |

Dart Frog starts the server by itself. netbridge finds it there on macOS and Linux, but not on Windows. Hot reload works, and the lines are right after it.

## How it gets in

netbridge adds options to `dart run`. They turn on the VM service of Dart, which a debugger uses too, and have the app wait before `main()`. netbridge loads its code through the service, then the app starts. That takes about a second. The service listens on this machine only, and its address has a secret in it.

You can still turn on a VM service of your own, for example with `dart run --enable-vm-service`.

## Limits

- Only `dart run` and `dart file.dart`. Programs made by `dart compile` have no VM service, and `dart test` runs as it is.
- If another program starts Dart, such as `make` or `melos`, netbridge finds it through the `PATH`. That works on macOS and Linux, in a folder with a `pubspec.yaml`.
- A server that reads its requests with `await for (final request in server)` has its calls in the list, but not under the request. `server.listen()` and shelf are fine.
- An isolate that your app starts is captured from a moment after its start. A client that it made before that is missed, and its calls are not put under a request.
- If your app sets `HttpOverrides.global` itself, the clients made after that are not captured.
- A redirect that the client follows by itself is one call, with the last answer.
- gRPC, HTTP/2 and other clients with sockets of their own are not captured. Of a WebSocket there is only the first request.
- With `--write-service-info` of your own netbridge stays out.
- If netbridge is killed with `kill -9` in the second before `main()`, the app keeps waiting. Ctrl+C ends it.
