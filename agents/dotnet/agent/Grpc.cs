using System.IO.Compression;
using System.Net.Http;
using System.Reflection;
using System.Runtime.CompilerServices;

namespace Netbridge;

/// <summary>
/// A gRPC call that the app makes with Grpc.Net.Client. That is a request of an HttpClient like any other, except that
/// its bodies are messages. What they are is found in the objects of the package: the agent isn't built against it, as
/// each app has a version of its own. Whatever isn't there is left out.
/// </summary>
internal sealed class GrpcCall
{
    private const string Status = "grpc-status", Text = "grpc-message", Compression = "grpc-encoding";
    private const int Canceled = 1, DeadlineExceeded = 4;
    private const BindingFlags Any = BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic;

    /// <summary>Those that the package has begun, by their request.</summary>
    private static readonly ConditionalWeakTable<HttpRequestMessage, GrpcCall> Begun = new();

    /// <summary>The object that the package has for the call, and what tells how that ended.</summary>
    private readonly object? call;
    private readonly Task? ending;
    private readonly GrpcMessages received;
    private bool isAnswered;

    public Call Told { get; }
    /// <summary>The headers that were told.</summary>
    public Headers Headers { get; }
    public Seen Sent { get; }
    public Seen Received => received.Add;

    /// <summary>
    /// The package asks who wants to know of a call before it does anything, and shows the request. The answer is no: to
    /// tell of it, it would start an Activity, and send a `traceparent` header along.
    /// </summary>
    public static bool Asks(string name, object? request)
    {
        if (request is HttpRequestMessage message) Quiet.Run(() => Of(message, Lines.OfApp));
        return false;
    }

    /// <summary>The call that a request is for, if it is one of gRPC. A connection may be made before there is a request to see.</summary>
    public static GrpcCall? Of(HttpRequestMessage request, Func<List<object>> stack)
    {
        if (Begun.TryGetValue(request, out var call)) return call;
        var type = request.Content?.GetType();
        if (type is not { IsGenericType: true, Namespace: not null } || !type.Namespace.StartsWith("Grpc.Net.Client") || type.GetGenericArguments().Length != 2) return null;
        call = new GrpcCall(request, request.Content!, type.GetGenericArguments(), stack());
        Begun.AddOrUpdate(request, call);
        return call;
    }

    private GrpcCall(HttpRequestMessage request, HttpContent content, Type[] types, List<object> stack)
    {
        try
        {
            call = FindCall(content, 3);
            ending = Get(call, "CallTask") as Task;
        }
        catch (Exception error)
        {
            Quiet.Trouble(error);
        }
        // Unary, ClientStreaming, ServerStreaming or DuplexStreaming.
        var kind = Get(Get(call, "Method"), "Type")?.ToString() ?? "";
        Headers = Headers.Of(request);
        Told = new Call(request.Method.Method, request.RequestUri!.AbsoluteUri, Headers, new Message().Add("source", "grpc").Add("http2", true).Add("stack", stack)
            .Add("requestStream", kind is "ClientStreaming" or "DuplexStreaming").Add("responseStream", kind is "ServerStreaming" or "DuplexStreaming"));
        Sent = new GrpcMessages(data => Told.RequestBody(data, NameOf(types[0]))) { Compression = Headers[Compression] }.Add;
        received = new GrpcMessages(data => Told.ResponseBody(data, NameOf(types[1])));
        // It may fail before there is anything to send.
        Whenever(ending, status => Finish(null, null, status));
    }

    /// <summary>It is in what writes the messages, and where in there depends on the version.</summary>
    private static object? FindCall(object holder, int depth)
    {
        if (holder.GetType().Name.StartsWith("GrpcCall`")) return holder;
        if (depth == 0) return null;
        if (holder is Delegate callback) return callback.Target == null ? null : FindCall(callback.Target, depth - 1);
        foreach (var field in holder.GetType().GetFields(Any | BindingFlags.DeclaredOnly))
        {
            if (field.IsStatic || field.FieldType.IsValueType || field.FieldType == holder.GetType().GetGenericArguments().FirstOrDefault()) continue;
            if (field.GetValue(holder) is { } value and not string and not Task && FindCall(value, depth - 1) is { } found) return found;
        }
        return null;
    }

    private static object? Get(object? from, string name) => from?.GetType().GetProperty(name, Any)?.GetValue(from);

    public void Answered(Headers headers)
    {
        isAnswered = true;
        received.Compression = headers[Compression];
        // An answer that is only an error has no body.
        if (OutcomeIn(headers) is { } outcome) Told.End(grpc: outcome);
    }

    // The .proto files

    /// <summary>
    /// The full name of a type that protoc has made. Its .proto file, and the ones that this one imports, are told to
    /// the collector before.
    /// </summary>
    private static string NameOf(Type type)
    {
        var descriptor = type.GetProperty("Descriptor", BindingFlags.Static | BindingFlags.Public)?.GetValue(null);
        if (Get(descriptor, "FullName") is not string name || Get(descriptor, "File") is not { } file) return "";
        var files = new Dictionary<string, object>();
        var todo = new Stack<object>(new[] { file });
        while (todo.TryPop(out var one))
        {
            if (!files.TryAdd((string)Get(one, "Name")!, one)) continue;
            foreach (var other in (IEnumerable<object>)Get(one, "Dependencies")!) todo.Push(other);
        }
        Link.SendFiles(files.Select(one => (one.Key, (Func<byte[]>)(() => BytesOf(Get(one.Value, "SerializedData")!)))));
        return name;
    }

    /// <summary>Those of a ByteString.</summary>
    private static byte[] BytesOf(object text) => (byte[])text.GetType().GetMethod("ToByteArray")!.Invoke(text, null)!;

    // The end

    /// <summary>What a server says of how a call went, if it is among these headers.</summary>
    public static Message? OutcomeIn(Headers headers)
    {
        if (!int.TryParse(headers[Status], out var code)) return null;
        var text = headers[Text];
        return Outcome(code, text == null ? null : Uri.UnescapeDataString(text));
    }

    private static Message Outcome(int code, string? text) => new Message().Add("code", code).Add("message", string.IsNullOrEmpty(text) ? null : text);

    public void Completed(HttpResponseMessage response)
    {
        var trailers = new Headers().Add(response.TrailingHeaders);
        if (OutcomeIn(trailers) is { } outcome) Told.End(trailers: trailers, grpc: outcome);
        else Finish(null, trailers);
    }

    public void Failed(Exception? error) => Finish(error, null);

    public void Dropped() => Finish(null, null);

    /// <summary>It didn't end by what the server said. The package knows what it tells the app then, or will in a moment.</summary>
    private void Finish(Exception? error, Headers? trailers)
    {
        if (ending == null) Finish(error, trailers, null);
        else Whenever(ending, status => Finish(error, trailers, status));
    }

    private static void Whenever(Task? ends, Action<object?> action) =>
        ends?.ContinueWith(_ => Quiet.Run(() => action(ends.IsCompletedSuccessfully ? Get(ends, "Result") : null)), CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);

    private void Finish(Exception? error, Headers? trailers, object? status)
    {
        var code = (Get(status, "StatusCode") as IConvertible)?.ToInt32(null);
        var text = Get(status, "Detail") as string;
        var outcome = code == null ? null : Outcome(code.Value, text);
        if (isAnswered)
        {
            Told.End(isCancelled: code == Canceled, trailers, outcome);
            return;
        }
        error ??= Get(status, "DebugException") as Exception;
        Told.Fail(code switch
        {
            Canceled => "the app canceled the call",
            DeadlineExceeded => "the deadline was over",
            _ => error != null ? Errors.Describe(error) : string.IsNullOrEmpty(text) ? "closed before the response was complete" : text,
        }, outcome);
    }
}

/// <summary>The messages in a body. Each has five bytes in front of it: whether it is compressed, and its length.</summary>
internal sealed class GrpcMessages
{
    /// <summary>One that is longer is told without its content.</summary>
    private const int MaxLength = 64 * 1024 * 1024;

    private readonly Seen got;
    private readonly byte[] head = new byte[5];
    private int headLength;
    private MemoryStream? message;
    private long left;

    public string? Compression;

    public GrpcMessages(Seen got) => this.got = got;

    public void Add(ReadOnlySpan<byte> data)
    {
        lock (head)
        {
            while (true)
            {
                if (message == null)
                {
                    var part = data[..Math.Min(head.Length - headLength, data.Length)];
                    part.CopyTo(head.AsSpan(headLength));
                    headLength += part.Length;
                    data = data[part.Length..];
                    if (headLength < head.Length) return;
                    left = System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(head.AsSpan(1));
                    message = new MemoryStream();
                }
                var some = data[..(int)Math.Min(left, data.Length)];
                if (message.Length < MaxLength) message.Write(some);
                left -= some.Length;
                data = data[some.Length..];
                if (left > 0) return;
                var whole = message;
                (message, headLength) = (null, 0);
                got(head[0] == 0 ? whole.GetBuffer().AsSpan(0, (int)whole.Length) : Decompressed(whole));
            }
        }
    }

    private byte[] Decompressed(MemoryStream message)
    {
        message.Position = 0;
        using Stream plain = Compression == "deflate" ? new ZLibStream(message, CompressionMode.Decompress) : new GZipStream(message, CompressionMode.Decompress);
        var all = new MemoryStream();
        plain.CopyTo(all);
        return all.ToArray();
    }
}
