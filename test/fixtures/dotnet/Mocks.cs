using System.Diagnostics;
using System.Net;

namespace Fixtures;

/// <summary>Calls that mock rules apply to, in each way that HttpClient has to make them. Prints what the app gets.</summary>
public static class Mocks
{
    private delegate Task<HttpResponseMessage> Send(HttpClient client, HttpRequestMessage request);

    private static readonly Dictionary<string, Send> Ways = new()
    {
        ["async"] = (client, request) => client.SendAsync(request),
        ["headers"] = (client, request) => client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead),
        ["sync"] = (client, request) => Task.FromResult(client.Send(request)),
        ["get"] = (client, request) =>
        {
            request.Method = HttpMethod.Get;
            request.Content = null;
            return client.SendAsync(request);
        },
        ["stream"] = (client, request) =>
        {
            request.Content = new StreamContent(new Endless());
            return client.SendAsync(request);
        },
        ["http2"] = (client, request) =>
        {
            request.Version = HttpVersion.Version20;
            return client.SendAsync(request);
        },
    };

    /// <summary>Nobody knows how long it is.</summary>
    private sealed class Endless : MemoryStream
    {
        public Endless() : base("sent"u8.ToArray()) { }
        public override bool CanSeek => false;
    }

    public static async Task<int> Run(string[] names)
    {
        // The first call takes longer than the others.
        using (var client = new HttpClient()) await client.GetStringAsync(Cases.Origin + "/json");
        foreach (var (name, send) in Ways)
        {
            foreach (var (what, url, timeout) in new[]
            {
                ("answer", Cases.Origin + "/answer", 5000),
                ("nowhere", "https://nowhere.test/items", 5000),
                ("refuse", Cases.Origin + "/refuse", 5000),
                ("refuse-late", Cases.Origin + "/refuse?late", 5000),
                ("late", Cases.Origin + "/echo?late", 5000),
                ("too-late", Cases.Origin + "/echo?late", 300),
                ("moved", Cases.Origin + "/gone", 5000),
                ("real", Cases.Origin + "/echo", 5000),
            })
            {
                using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeout) };
                using var request = new HttpRequestMessage(HttpMethod.Post, $"{url}{(url.Contains('?') ? '&' : '?')}by={name}") { Content = new StringContent("sent") };
                request.Headers.Add("Origin", "http://app.test");
                var watch = Stopwatch.StartNew();
                string seen;
                try
                {
                    using var response = await send(client, request);
                    var header = response.Headers.TryGetValues("x-mock", out var values) ? string.Join(",", values) : "none";
                    seen = $"{(int)response.StatusCode} {header} {response.RequestMessage!.RequestUri!.PathAndQuery} {response.Version} {await response.Content.ReadAsStringAsync()}";
                }
                catch (Exception error)
                {
                    seen = Cases.Error(error);
                }
                Console.WriteLine($"{name} {what} {(watch.ElapsedMilliseconds > 1400 ? "late" : "in time")} {seen} | {request.RequestUri!.AbsolutePath} {request.Version} {request.Content?.GetType().Name ?? "none"} {request.Headers.Count()}");
            }
        }

        // What HttpClient begins for those that trace its calls has to end too.
        var (begun, ended) = (0, 0);
        using var listener = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "System.Net.Http",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllData,
            ActivityStarted = _ => begun++,
            ActivityStopped = _ => ended++,
        };
        ActivitySource.AddActivityListener(listener);
        foreach (var path in new[] { "answer", "refuse", "echo" })
        {
            using var client = new HttpClient();
            await Cases.ErrorOf(async () => (await client.GetAsync($"{Cases.Origin}/{path}?by=traced")).Dispose());
        }
        Console.WriteLine($"traced {begun} {ended}");
        return 0;
    }
}
