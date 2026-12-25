# .NET

```bash
npx netbridge dotnet watch
npx netbridge dotnet run --project src/Shop.Api
npx netbridge --keep-open dotnet test
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works from .NET 6 on, and you don't add a package to your project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures every call that goes through `HttpClient`. RestSharp, Refit, Flurl, `HttpWebRequest` and `WebClient` all use it, and so do the SDKs of AWS, Azure, Stripe and OpenAI. gRPC calls through `Grpc.Net.Client` are in the list as well. See [HTTP/2 and gRPC](grpc.md).

It groups the calls of an ASP.NET Core server under the request they were made for, those of a gRPC service too. netbridge follows a request through `await` and `Task.Run`. If the command starts the app host of Aspire, you see the calls of all the projects it runs.

## With your framework

| Framework | Command |
| --- | --- |
| ASP.NET Core, minimal API or MVC | `npx netbridge dotnet watch` or `npx netbridge dotnet run` |
| Blazor Server | `npx netbridge dotnet watch` |
| Worker service | `npx netbridge dotnet run` |

- `IHttpClientFactory` works with named and typed clients.
- Worker service: it gets no requests, so each call stands on its own.
- `dotnet watch --no-hot-reload` starts your app without netbridge, and the list stays empty. Use `dotnet watch` or `dotnet run`.
- Blazor Server: calls that a page makes while it is rendered are grouped under the request for the page.

## Limits

A few things don't work, or work differently:

- netbridge gets into .NET through `DOTNET_STARTUP_HOOKS`. When npm or `dotnet watch` sets that variable for your app, netbridge adds itself to the new value. In a Makefile or a shell file it can't, and the list stays empty. Write `DOTNET_STARTUP_HOOKS="hook.dll:$DOTNET_STARTUP_HOOKS"` there, or `$$DOTNET_STARTUP_HOOKS` in a Makefile.
- Apps published as trimmed or with Native AOT keep netbridge out. .NET Framework and Mono run without it.
- `HttpClient` itself tells netbridge about its calls. If your app turns that off, with `ActivityHeadersPropagator = null` or by setting `System.Net.Http.EnableActivityPropagation` to `false`, they don't show up.
- The request headers in the list lack the cookies of a `CookieContainer`. When a server asks for a password first, you see only the request that has it.
- A mock rule with a `response` doesn't work for an `HttpClient` that uses a proxy on another machine.
- `HttpClient` counts a mocked call as one to `127.0.0.1` in its metrics, because netbridge is what answers it.
- Calls that a background service makes stand on their own, also when a request asked for them. The same goes for those of an `HttpListener` server.
- Calls through the old `Grpc.Core` package and through `WinHttpHandler` don't show up. netbridge names them above the list once your app loads one of them, and a server on `Grpc.Core` does that too.
- After a hot reload the lines may be off until the app starts again. An app published as a single file has no lines, and neither do calls through `HttpWebRequest.GetResponseAsync`, which .NET makes on another thread.
- `--overlay` doesn't add its bubble to the pages of a .NET server.
