# React Native and Expo

Start your dev server with netbridge, and the HTTP calls that your app makes on the phone or in an emulator show up in the list.

```bash
npx netbridge expo start
npx netbridge react-native start
npx netbridge
```

This works from React Native 0.76 and Expo SDK 52 on. It was tried in the Android emulator and the iOS simulator, not on a real phone yet. You don't add a package or change a file of your project. If the app is already open, reload it once. You see each call with its headers, bodies, timing and the line of your code it came from. [Mock rules](mocks.md) apply to the calls on the phone too, also when you change them while the app runs.

| Your setup | Command |
| --- | --- |
| Expo, with or without Expo Router | `npx netbridge expo start` |
| Expo Router with API routes | the same: the calls that a route makes are under the request from the phone |
| Expo with a development build | `npx netbridge expo start --dev-client` |
| React Native without Expo | `npx netbridge react-native start` |
| A backend of your own | `npx netbridge <the command that starts it>` |

Without Expo, start the dev server first and then run `npx react-native run-android` or `run-ios` in another terminal. They use the server that is already there.

netbridge captures calls made with `fetch`, `XMLHttpRequest`, `expo/fetch` and axios. TanStack Query, Apollo Client and most other libraries use one of these, so you see their calls as well.

## The backend of your app

netbridge can also run the server that your app talks to:

```bash
npx netbridge npm run dev
npx netbridge bin/rails server -b 0.0.0.0
npx netbridge python manage.py runserver 0.0.0.0:8000
```

Each request from the phone is in the list, with the calls that the server made for it under it. This works for every language that netbridge supports, and for release builds of the app too.

The phone has to be able to reach that server:

- The Android emulator finds your computer at `10.0.2.2`, so use `http://10.0.2.2:3000`.
- On an Android phone with a USB cable, run `adb reverse tcp:3000 tcp:3000`. Then `http://localhost:3000` works on the phone. This works for the emulator as well.
- The iOS simulator can use `http://localhost:3000`.
- Any other phone needs the address of your computer in your Wi-Fi, like `http://192.168.1.20:3000`. The server has to listen on `0.0.0.0` for that, not only on `localhost`.

If you run both the app and its backend with netbridge, a call is in the list of each. netbridge doesn't connect the two, except for the API routes of Expo Router.

## When to use React Native DevTools instead

React Native DevTools has a Network panel of its own (press `j` in the terminal). If you only want to look at the calls of the app, it is the better tool: it also shows images, WebSockets and the headers that the phone adds. netbridge is for mocking calls, for seeing them next to those of your server, and for [letting an AI agent read them](ai-agents.md).

## What doesn't work

- Only development bundles that Metro serves are captured. Release builds, `expo export`, `react-native bundle` and EAS builds never contain anything of netbridge.
- Calls made in native code aren't in the list: images, videos, WebSockets, and SDKs like Firebase that have a client of their own.
- You don't see the headers that the phone adds itself, such as `User-Agent` and cookies. Of a redirect you see the last answer only.
- Bodies are cut at 256 KB. `NETBRIDGE_BODY_LIMIT` changes that, up to 1 MB for the calls on the phone. Files in a form show up by name only.
- For Apollo, the line is one in Apollo's package, not in your code.
- After Fast Refresh, line numbers can be off until you reload the app.
- With `npx expo start --web`, or `w` in the terminal, the calls of the browser aren't captured. Those of the API routes are.

## Who can see the calls

The dev server is open to your Wi-Fi, with or without netbridge. The list isn't: it stays on your computer. Someone in the same network who loads your app's bundle from the dev server can read your mock rules in it, and could add calls to your list. They can't read the calls that are there.
