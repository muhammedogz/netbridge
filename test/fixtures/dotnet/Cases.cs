using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Fixtures;

/// <summary>
/// What an app on .NET does that netbridge has a hand in. Each case returns what the app gets to see of it, so that
/// this can be compared. The url of a call has the name of its case in it, and for gRPC the metadata has.
/// </summary>
public static class Cases
{
    public static readonly string Origin = Environment.GetEnvironmentVariable("ORIGIN")!;
    /// <summary>No server is there.</summary>
    private const string Nobody = "http://127.0.0.1:9/";
    private static readonly HttpClient Client = new();

    public static async Task<int> Run(string[] names)
    {
        foreach (var name in names.Length > 0 ? names : All.Keys.ToArray()) Console.WriteLine($"{name} {await SeenIn(name)}");
        return 0;
    }

    public static readonly SortedDictionary<string, Func<Task<object?>>> All = new(
        new[] { typeof(Cases), typeof(Shops) }
            .SelectMany(type => type.GetMethods(BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.DeclaredOnly))
            .Where(method => method.ReturnType == typeof(Task<object?>) && method.GetParameters().Length == 0 && !method.Name.StartsWith('<'))
            .ToDictionary(method => method.Name, method => method.CreateDelegate<Func<Task<object?>>>()),
        StringComparer.Ordinal);

    private static readonly JsonSerializerOptions Plainly = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    /// <summary>What the app sees in a case, or the error it gets.</summary>
    public static async Task<string> SeenIn(string name)
    {
        object? seen;
        try
        {
            seen = await All[name]();
        }
        catch (Exception error)
        {
            seen = Error(error);
        }
        // Another port each time.
        return Regex.Replace(JsonSerializer.Serialize(seen, Plainly), @"(127\.0\.0\.1|localhost):\d{4,}", "HOST");
    }

    /// <summary>
    /// An error with all that are inside of it, as the app can print it. What is inside of one that was canceled is
    /// another matter each time, without netbridge too.
    /// </summary>
    public static string Error(Exception? error) => error switch
    {
        null => "",
        OperationCanceledException { InnerException: not TimeoutException } or TimeoutException => error.GetType().Name,
        _ => $"{error.GetType().Name}: {error.Message}{(error.InnerException == null ? "" : " < " + Error(error.InnerException))}",
    };

    public static async Task<string> ErrorOf(Func<Task> action)
    {
        try
        {
            await action();
            return "none";
        }
        catch (Exception error)
        {
            return Error(error);
        }
    }

    private static string Url(string path, [System.Runtime.CompilerServices.CallerMemberName] string of = "") => $"{Origin}{path}{(path.Contains('?') ? '&' : '?')}case={of}";

    private static object HeadersOf(HttpContent content) => content.Headers.Select(header => $"{header.Key}: {string.Join(" | ", header.Value)}").ToArray();

    // HttpClient

    private static async Task<object?> GetString() => await Client.GetStringAsync(Url("/json"));

    private static async Task<object?> PostJson()
    {
        using var response = await Client.PostAsJsonAsync(Url("/echo"), new { a = new object[] { 1, "ü" } });
        return new object?[] { (int)response.StatusCode, response.ReasonPhrase, response.Version.ToString(), HeadersOf(response.Content), await response.Content.ReadFromJsonAsync<JsonElement>(), response.RequestMessage!.Content!.GetType().Name };
    }

    private static async Task<object?> PostNothing()
    {
        using var response = await Client.PostAsync(Url("/echo"), null);
        return new object?[] { await response.Content.ReadAsStringAsync(), response.RequestMessage!.Content == null };
    }

    /// <summary>A body whose length nobody knows, so that it goes out in pieces.</summary>
    private static async Task<object?> PostStream()
    {
        using var request = new HttpRequestMessage(HttpMethod.Put, Url("/echo")) { Content = new StreamContent(new Unseekable("one two"u8.ToArray())) };
        using var response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        return await response.Content.ReadAsStringAsync();
    }

    private static async Task<object?> PostForm()
    {
        using var form = new MultipartFormDataContent("part") { { new StringContent("7"), "id" }, { new ByteArrayContent(new byte[] { 1, 2 }), "file", "two.bin" } };
        using var response = await Client.PostAsync(Url("/echo"), form);
        return await response.Content.ReadAsStringAsync();
    }

    private static async Task<object?> Gzip()
    {
        using var client = new HttpClient(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.All });
        using var response = await client.GetAsync(Url("/gzip"));
        return new[] { HeadersOf(response.Content), await response.Content.ReadAsStringAsync() };
    }

    private static async Task<object?> GzipAsItIs() => (await Client.GetByteArrayAsync(Url("/gzip"))).Length;

    private static async Task<object?> Redirect()
    {
        using var response = await Client.GetAsync(Url("/moved"));
        return new object?[] { (int)response.StatusCode, response.RequestMessage!.RequestUri!.AbsolutePath, await response.Content.ReadAsStringAsync() };
    }

    private static async Task<object?> NotFound() => await Client.GetStringAsync(Url("/nowhere"));

    private static async Task<object?> Head()
    {
        using var response = await Client.SendAsync(new HttpRequestMessage(HttpMethod.Head, Url("/json")));
        return new object?[] { (int)response.StatusCode, HeadersOf(response.Content), await response.Content.ReadAsStringAsync() };
    }

    private static async Task<object?> Refused() => await Client.GetStringAsync(Nobody + "?case=Refused");

    private static async Task<object?> ClosedByTheServer() => await Client.GetStringAsync(Url("/boom"));

    /// <summary>The app reads a little of a long answer, and has enough.</summary>
    private static async Task<object?> GivenUp()
    {
        using var stream = await Client.GetStreamAsync(Url("/slow?times=600"));
        var one = new byte[1];
        return new object[] { await stream.ReadAsync(one), stream.CanRead, stream.CanSeek, stream.CanWrite };
    }

    /// <summary>Nothing but the stream is left of the response.</summary>
    private static async Task<object?> OnlyTheStream()
    {
        using var stream = await Client.GetStreamAsync(Url("/slow?times=3"));
        var one = new byte[1];
        var count = await stream.ReadAsync(one);
        GC.Collect();
        GC.WaitForPendingFinalizers();
        using var reader = new StreamReader(stream);
        return new object[] { count, await reader.ReadToEndAsync() };
    }

    private static async Task<object?> TooSlow()
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(300) };
        return await client.GetStringAsync(Url("/slow?times=600"));
    }

    private static async Task<object?> Cancelled()
    {
        using var cancel = new CancellationTokenSource(300);
        using var response = await Client.GetAsync(Url("/slow?times=600"), HttpCompletionOption.ResponseHeadersRead, cancel.Token);
        return await ErrorOf(() => response.Content.ReadAsStringAsync(cancel.Token));
    }

    /// <summary>More than is kept of a body.</summary>
    private static async Task<object?> Big()
    {
        using var response = await Client.GetAsync(Url("/big?kb=300"), HttpCompletionOption.ResponseHeadersRead);
        var to = new MemoryStream();
        await response.Content.CopyToAsync(to);
        return to.Length;
    }

    private static async Task<object?> TooBigForTheApp()
    {
        using var client = new HttpClient { MaxResponseContentBufferSize = 1000 };
        return await client.GetStringAsync(Url("/big?kb=2"));
    }

    private static Task<object?> Synchronous()
    {
        using var response = Client.Send(new HttpRequestMessage(HttpMethod.Post, Url("/echo")) { Content = new StringContent("sync") });
        using var reader = new StreamReader(response.Content.ReadAsStream());
        return Task.FromResult<object?>(reader.ReadToEnd());
    }

    private static async Task<object?> WebRequests()
    {
        var request = WebRequest.CreateHttp(Url("/echo"));
        request.Method = "POST";
        using (var body = request.GetRequestStream()) body.Write("old"u8);
        using var response = request.GetResponse();
        using var client = new WebClient();
        return new[] { new StreamReader(response.GetResponseStream()).ReadToEnd(), await client.DownloadStringTaskAsync(Url("/json")) };
    }

    /// <summary>With a callback, as it was done before there was `await`.</summary>
    private static async Task<object?> Callbacks()
    {
        using var stream = await Client.GetStreamAsync(Url("/json"));
        var (buffer, state, text) = (new byte[10], new object(), "");
        var whole = new TaskCompletionSource<string>();
        void Read() => stream.BeginRead(buffer, 0, buffer.Length, result =>
        {
            var count = stream.EndRead(result);
            text += Encoding.ASCII.GetString(buffer, 0, count);
            if (count > 0 && result.AsyncState == state) Read();
            else whole.SetResult(text);
        }, state);
        Read();
        return await whole.Task;
    }

    /// <summary>A plugin that makes a call. Once the app has no more use for it, nobody may hold on to it.</summary>
    private static async Task<object?> Plugin()
    {
        var plugin = CallFromPlugin();
        for (var i = 0; plugin.IsAlive && i < 100; i++)
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
            await Task.Delay(10);
        }
        return plugin.IsAlive ? "still there" : "gone";
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference CallFromPlugin()
    {
        var context = new AssemblyLoadContext("plugin", isCollectible: true);
        var caller = context.LoadFromAssemblyPath(typeof(Caller).Assembly.Location).GetType(typeof(Caller).FullName!)!;
        caller.GetMethod("Call")!.Invoke(null, new object[] { Url("/json", "Plugin") });
        context.Unload();
        return new WeakReference(context);
    }

    public static class Caller
    {
        public static void Call(string url)
        {
            using var client = new HttpClient();
            using var response = client.Send(new HttpRequestMessage(HttpMethod.Get, url));
            response.Content.ReadAsStream().CopyTo(Stream.Null);
        }
    }

    /// <summary>One that waits for something before it sends, as those for tokens do, and one that tries again.</summary>
    private sealed class Patient : DelegatingHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            await Task.Delay(10, token);
            request.Headers.TryAddWithoutValidation("x-token", "from the handler");
            using (var first = await base.SendAsync(request, token)) await first.Content.LoadIntoBufferAsync();
            return await base.SendAsync(request, token);
        }
    }

    private static async Task<object?> Handlers()
    {
        using var client = new HttpClient(new Patient { InnerHandler = new HttpClientHandler() });
        var content = new StringContent("twice");
        using var response = await client.PostAsync(Url("/echo"), content);
        return new object[] { await response.Content.ReadAsStringAsync(), response.RequestMessage!.Content == content };
    }

    private static async Task<object?> AtTheSameTime() => await Task.WhenAll(Enumerable.Range(0, 3).Select(_ => Client.GetStringAsync(Url("/json"))));

    private static async Task<object?> BadRequests() => new[]
    {
        await ErrorOf(() => Client.GetStringAsync("nowhere")),
        await ErrorOf(() => Client.GetStringAsync("ftp://127.0.0.1/")),
        await ErrorOf(() => Client.SendAsync(new HttpRequestMessage(HttpMethod.Post, Url("/echo")) { Content = new Failing() })),
    };

    private sealed class Failing : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) => throw new InvalidOperationException("the app's own");
        protected override bool TryComputeLength(out long length)
        {
            length = 3;
            return true;
        }
    }

    private sealed class Unseekable : MemoryStream
    {
        public Unseekable(byte[] data) : base(data) { }
        public override bool CanSeek => false;
    }

    /// <summary>It is sent, and then once more with the password that the server asks for.</summary>
    private static async Task<object?> Password() => await With(builder => builder.WebHost.UseUrls("http://127.0.0.1:0"), app => app.MapPost("/secret", async context =>
    {
        using var reader = new StreamReader(context.Request.Body);
        var body = await reader.ReadToEndAsync();
        context.Response.StatusCode = context.Request.Headers.Authorization.Count > 0 ? 200 : 401;
        if (context.Response.StatusCode == 401) context.Response.Headers.WWWAuthenticate = "Basic realm=here";
        else await context.Response.WriteAsync($"{context.Request.Headers.Authorization} {body}");
    }), async url =>
    {
        using var client = new HttpClient(new HttpClientHandler { Credentials = new NetworkCredential("me", "secret") });
        using var response = await client.PostAsync($"{url}/secret?case=Password", new StringContent("once"));
        return (object?)new object[] { (int)response.StatusCode, await response.Content.ReadAsStringAsync() };
    });

    /// <summary>The server has closed the connection that the client still has, so that the client makes another one and starts over.</summary>
    private static async Task<object?> OnceMore()
    {
        var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        var serving = Task.Run(async () =>
        {
            for (var i = 0; i < 2; i++)
            {
                using var connection = await server.AcceptTcpClientAsync();
                using var reader = new StreamReader(connection.GetStream());
                while (await reader.ReadLineAsync() is not (null or "")) { }
                await connection.GetStream().WriteAsync("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"u8.ToArray());
                // One more request on the first connection, and no answer.
                while (i == 0 && await reader.ReadLineAsync() is not (null or "")) { }
            }
        });
        using var client = new HttpClient();
        var url = $"http://{server.LocalEndpoint}/once-more?case=OnceMore";
        var seen = new[] { await client.GetStringAsync(url), await client.GetStringAsync(url) };
        await serving;
        server.Stop();
        return seen;
    }

    /// <summary>The body waits for the server to say that it wants it.</summary>
    private static async Task<object?> Expects()
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, Url("/echo")) { Content = new StringContent("wanted") };
        request.Headers.ExpectContinue = true;
        using var response = await Client.SendAsync(request);
        return await response.Content.ReadAsStringAsync();
    }

    // ASP.NET Core, and what it calls

    /// <summary>A server of the app on a port of its own.</summary>
    public static async Task<T> With<T>(Action<WebApplicationBuilder> build, Action<WebApplication> map, Func<string, Task<T>> action)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        build(builder);
        await using var app = builder.Build();
        map(app);
        await app.StartAsync();
        return await action(app.Urls.First());
    }

    private static async Task<object?> Server()
    {
        var later = new TaskCompletionSource<string>();
        return await With(builder => builder.WebHost.UseUrls("http://127.0.0.1:0"), app =>
        {
            app.MapGet("/users/{name}", async (string name, HttpContext context) =>
            {
                context.Response.Headers["x-of"] = "the app";
                return $"{name} {await Client.GetStringAsync(Url("/json", "Server"))}";
            });
            app.MapPost("/later", () =>
            {
                _ = Task.Run(async () => later.SetResult(await Client.GetStringAsync(Url("/terse", "Server"))));
                return Results.Accepted();
            });
            app.MapGet("/fails", string () => throw new InvalidOperationException("the app's own"));
            app.MapGet("/quiet", () => "no call");
        }, async url =>
        {
            using var client = new HttpClient();
            using var user = await client.GetAsync($"{url}/users/a%20b?in=Server&case=of-the-server");
            using var accepted = await client.PostAsync($"{url}/later?in=Server&case=of-the-server", new StringContent("x"));
            using var failed = await client.GetAsync($"{url}/fails?in=Server&case=of-the-server");
            return (object?)new object?[]
            {
                (int)user.StatusCode, user.Headers.Select(header => header.Key).OrderBy(name => name).ToArray(), await user.Content.ReadAsStringAsync(),
                (int)accepted.StatusCode, await later.Task, (int)failed.StatusCode, await failed.Content.ReadAsStringAsync(),
                await client.GetStringAsync($"{url}/quiet?in=Server&case=of-the-server"),
            };
        });
    }

    private static async Task<object?> Http2()
    {
        return await With(
            builder => builder.WebHost.ConfigureKestrel(kestrel => kestrel.Listen(IPAddress.Loopback, 0, listen => listen.Protocols = Microsoft.AspNetCore.Server.Kestrel.Core.HttpProtocols.Http2)),
            app => app.MapPost("/two", async context =>
            {
                context.Response.DeclareTrailer("x-took");
                await context.Request.Body.CopyToAsync(context.Response.Body);
                context.Response.AppendTrailer("x-took", "3ms");
            }),
            async url =>
            {
                using var client = new HttpClient { DefaultRequestVersion = HttpVersion.Version20, DefaultVersionPolicy = HttpVersionPolicy.RequestVersionExact };
                using var response = await client.PostAsync($"{url}/two?case=Http2", new StringContent("over two"));
                var body = await response.Content.ReadAsStringAsync();
                return (object?)new object?[] { response.Version.ToString(), response.ReasonPhrase, body, response.TrailingHeaders.Select(header => header.Key).ToArray() };
            });
    }

    private static async Task<object?> WebSocket()
    {
        return await With(builder => builder.WebHost.UseUrls("http://127.0.0.1:0"), app =>
        {
            app.UseWebSockets();
            app.Map("/socket", async context =>
            {
                using var socket = await context.WebSockets.AcceptWebSocketAsync();
                var buffer = new byte[100];
                var got = await socket.ReceiveAsync(buffer, default);
                await socket.SendAsync(buffer.AsMemory(0, got.Count), WebSocketMessageType.Text, true, default);
                await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", default);
            });
        }, async url =>
        {
            using var socket = new ClientWebSocket();
            await socket.ConnectAsync(new Uri(url.Replace("http", "ws") + "/socket?case=WebSocket"), default);
            await socket.SendAsync("hello"u8.ToArray(), WebSocketMessageType.Text, true, default);
            var buffer = new byte[100];
            var got = await socket.ReceiveAsync(buffer, default);
            return (object?)Encoding.UTF8.GetString(buffer, 0, got.Count);
        });
    }
}
