using System.Diagnostics;
using System.Net.Http;
using System.Net.Http.Headers;

namespace Netbridge;

/// <summary>One call, as it is told to the collector. Every method sends a message. After the last one they do nothing.</summary>
internal sealed class Call
{
    /// <summary>Bytes of each body that are passed on. Of the rest only their number is.</summary>
    private static readonly int Limit = int.TryParse(Environment.GetEnvironmentVariable("NETBRIDGE_BODY_LIMIT"), out var limit) ? limit : 256 * 1024;
    /// <summary>Milliseconds between two messages that have nothing but that number.</summary>
    private const int CountEvery = 100;

    private static readonly string Prefix = $"{Environment.ProcessId}-{Guid.NewGuid().ToString("N")[..8]}-";
    private static int count, underWay;

    public static bool AreUnderWay => Volatile.Read(ref underWay) > 0;

    /// <summary>The request that the app's own server is handling here.</summary>
    public static readonly AsyncLocal<Call?> Inbound = new();

    /// <summary>For each side, the bytes that may still be passed on, and those that are counted but not told yet.</summary>
    private sealed class Side
    {
        public int Room = Limit;
        public long Counted;
    }

    private readonly string id = Prefix + Interlocked.Increment(ref count);
    /// <summary>Milliseconds since 1970. The time never jumps, as that of the system does whenever it is set.</summary>
    private readonly double epoch = (DateTime.UtcNow - DateTime.UnixEpoch).TotalMilliseconds - Ticks;
    private readonly Side sent = new(), received = new();
    private double toldAt;
    private bool isOver;

    private static double Ticks => Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;

    /// <summary>`more`: what else there is to say from the start.</summary>
    public Call(string method, string url, Headers headers, Message more)
    {
        Interlocked.Increment(ref underWay);
        more.Add("pid", Environment.ProcessId).Add("method", method).Add("url", url).Add("headers", headers.List).Add("parentId", Inbound.Value?.id);
        Tell("start", more);
    }

    private void Tell(string phase, Message message)
    {
        if (isOver) return;
        toldAt = epoch + Ticks;
        Link.Send(message.Add("id", id).Add("phase", phase).Add("ts", toldAt));
    }

    /// <summary>The headers as they went out, if they are not the ones from the start.</summary>
    public void Request(Headers headers)
    {
        lock (this) Tell("request", new Message().Add("headers", headers.List));
    }

    public void RequestBody(ReadOnlySpan<byte> data, string? type = null) => Piece("request", sent, data, type);

    public void Response(int status, string? reason, Headers headers, bool isHttp2)
    {
        lock (this) Tell("response", new Message().Add("status", status).Add("statusText", reason ?? "").Add("headers", headers.List).Add("http2", isHttp2 ? true : null));
    }

    public void ResponseBody(ReadOnlySpan<byte> data, string? type = null) => Piece("body", received, data, type);

    /// <summary>With a type it is a whole message, which counts even if it is empty.</summary>
    private void Piece(string phase, Side side, ReadOnlySpan<byte> data, string? type)
    {
        if (data.IsEmpty && type == null) return;
        lock (this)
        {
            if (isOver) return;
            var part = data[..Math.Min(side.Room, data.Length)];
            var size = data.Length + side.Counted;
            side.Room -= part.Length;
            if (part.IsEmpty && size > 0 && epoch + Ticks - toldAt < CountEvery)
            {
                side.Counted = size;
                return;
            }
            side.Counted = 0;
            var isWhole = size == part.Length;
            Tell(phase, new Message().Add("body", part.IsEmpty && !isWhole ? null : Convert.ToBase64String(part)).Add("size", isWhole ? null : size).Add("type", type));
        }
    }

    /// <summary>`isCancelled`: the app didn't want the rest of the body.</summary>
    public void End(bool isCancelled = false, Headers? trailers = null, Message? grpc = null) =>
        Finish("end", new Message().Add("cancelled", isCancelled ? true : null).Add("trailers", trailers?.List).Add("grpc", grpc));

    public void Fail(string error, Message? grpc = null) => Finish("error", new Message().Add("error", error).Add("grpc", grpc));

    private void Finish(string phase, Message message)
    {
        lock (this)
        {
            if (isOver) return;
            if (sent.Counted > 0) Tell("request", new Message().Add("size", sent.Counted));
            Tell(phase, message.Add("size", received.Counted > 0 ? received.Counted : null));
            isOver = true;
        }
        Interlocked.Decrement(ref underWay);
        Link.Ended();
    }
}

/// <summary>Headers as a list of names and values, in the way that they are on the wire.</summary>
internal sealed class Headers
{
    public readonly List<object> List = new();

    /// <summary>Those of a request as they go out. HttpClient adds a few only when it writes them.</summary>
    public static Headers Of(HttpRequestMessage request)
    {
        var (url, all) = (request.RequestUri!, new Headers());
        // HTTP/2 has something else for it, which tells the same.
        if (!request.Headers.NonValidated.Contains("Host")) all.Add("Host", url.IsDefaultPort ? url.IdnHost : $"{url.IdnHost}:{url.Port}");
        all.Add(request.Headers).Add(request.Content?.Headers);
        if (SaysThatThereIsNoBody(request)) all.Add("Content-Length", "0");
        return all;
    }

    public static bool SaysThatThereIsNoBody(HttpRequestMessage request) =>
        request.Content == null && request.Method.Method.ToUpperInvariant() is not ("GET" or "HEAD" or "CONNECT" or "DELETE" or "OPTIONS" or "TRACE");

    public Headers Add(string name, string value)
    {
        List.Add(new object[] { name, value });
        return this;
    }

    public Headers Add(HttpHeaders? headers)
    {
        if (headers == null) return this;
        // To read them in any other way would have .NET parse them, and then write them in its own way.
        foreach (var (name, values) in headers.NonValidated)
        {
            foreach (var value in values) Add(name, value);
        }
        return this;
    }

    /// <summary>The first value of that name.</summary>
    public string? this[string name] => (string?)((object[]?)List.Find(header => string.Equals((string)((object[])header)[0], name, StringComparison.OrdinalIgnoreCase)))?[1];

    public bool IsSame(Headers other) => List.Count == other.List.Count && List.Zip(other.List).All(both => ((object[])both.First).SequenceEqual((object[])both.Second));
}
