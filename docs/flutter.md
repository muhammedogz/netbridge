# Flutter

There are two sides to look at when you work on a mobile app: the calls that the app makes, and the calls that your backend makes for them. netbridge can show both.

## The calls of the app

```sh
npx netbridge flutter run
npx netbridge flutter run -d emulator-5554
npx netbridge flutter run -t lib/main_dev.dart --flavor dev
npx netbridge fvm flutter run
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

Open the address that netbridge prints on your computer, not on the phone. The app needs no change, and the phone needs no proxy and no certificate.

```dart
import 'package:dio/dio.dart';
import 'package:http/http.dart' as http;

final user = await http.get(Uri.parse('https://api.example.com/me'));
final orders = await Dio().get('https://api.example.com/orders');
```

Both are in the list, with headers, bodies, status, timing and the line in `lib/`. So are the calls that the app makes while it starts. Hot reload and hot restart work as ever.

[Mock rules](mocks.md) work too. They can answer a call, delay it or have it fail.

### How it gets in

Flutter starts a small file that netbridge makes in a temporary folder. It loads the code of netbridge and then calls the `main()` of your app. That is why Flutter prints `Launching /tmp/netbridge-dart-…/main.dart`. The calls come to your computer through the VM service of Flutter, which hot reload uses as well.

### Limits

- Debug mode only. With `--release` or `--profile` Flutter runs as it does without netbridge.
- Not for the web. There the network tab of the browser has all calls.
- Tested on Flutter's own test device, on the iOS simulator and on the Android emulator, not on a real phone yet.
- Only `flutter run`, typed right behind `netbridge`. If you start the app from an IDE or a script, netbridge is not in it.
- Mock rules apply once netbridge is connected, which takes a moment. The first calls after a start or a hot restart can still reach the real backend.
- Clients that use the network code of the phone, such as `cupertino_http` and `cronet_http`, are not captured. Neither are gRPC and the calls of native plugins.
- If your app sets `HttpOverrides.global`, for example to accept a certificate of your own, the clients made after that are not captured.
- An isolate of its own, such as in `compute()`, is not captured.
- The app that stays on the phone after `flutter run` has the code of netbridge in it. Opened without netbridge it stops keeping calls after a minute. The next `flutter run` or `flutter install` replaces it.

## The backend of the app

Start your backend with netbridge, in any [language it supports](../README.md). Each request from the phone is in the list, with the calls that your backend made for it below.

```sh
npx netbridge dart run bin/server.dart
npx netbridge pnpm dev
npx netbridge python manage.py runserver 0.0.0.0:8000
```

A request that made no call is not in the list.

The phone has to reach the server on your computer. On a phone `localhost` is the phone itself.

| Where the app runs | Address of a server on port 8000 |
|---|---|
| Android emulator | `http://10.0.2.2:8000` |
| Android phone on USB | `http://localhost:8000`, after `adb reverse tcp:8000 tcp:8000` |
| iOS simulator | `http://localhost:8000` |
| Any phone in the same network | `http://192.168.1.20:8000`, with the address of your computer |

For the last one the server has to listen on `0.0.0.0` and not only on `localhost`, and the firewall has to let it through. Android and iOS block plain `http` in some builds. If a call fails at once, look there first.

Both can run at the same time. Each netbridge has a list of its own, and the second one takes the next free port.
