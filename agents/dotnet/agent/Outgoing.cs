using System.Collections.Concurrent;
using System.Net;
using System.Net.Http;
using System.Reflection;

namespace Netbridge;

/// <summary>
/// A request of an HttpClient on its way out, and the response to it. .NET shows the request right before it goes to a
/// connection. By then the app and the client are done with it, so what is changed here gets sent, and is changed back
/// before the app can see it. One that is sent to another address comes by again.
/// </summary>
internal sealed class Outgoing
{
    /// <summary>Those that are under way, by the number that .NET gives them.</summary>
    private static readonly ConcurrentDictionary<Guid, Outgoing> UnderWay = new();

    private readonly HttpRequestMessage request;
    private readonly Uri url;
    private readonly HttpContent? content;
    private readonly Version version;
    private readonly HttpVersionPolicy policy;
    private readonly Rule? rule;
    private readonly GrpcCall? grpc;
    private readonly Headers headers;
    private readonly Call call;
    private Exception? error;

    public static void On(string name, object happened)
    {
        switch (name)
        {
            case "System.Net.Http.Request":
                Began(Of<HttpRequestMessage>(happened, "Request")!, Of<Guid>(happened, "LoggingRequestId"));
                break;
            case "System.Net.Http.Exception":
                var request = Of<HttpRequestMessage>(happened, "Request");
                foreach (var one in UnderWay.Values)
                {
                    if (one.request == request) one.error = Of<Exception>(happened, "Exception");
                }
                break;
            case "System.Net.Http.Response":
                if (UnderWay.TryRemove(Of<Guid>(happened, "LoggingRequestId"), out var outgoing)) outgoing.Ended(Of<HttpResponseMessage>(happened, "Response"));
                break;
        }
    }

    private static T? Of<T>(object happened, string name) => (T?)happened.GetType().GetProperty(name)!.GetValue(happened);

    private static void Began(HttpRequestMessage request, Guid id)
    {
        if (request.RequestUri is not { IsAbsoluteUri: true } url || Link.IsOwn(url)) return;
        var outgoing = new Outgoing(request, url);
        try
        {
            outgoing.Divert();
        }
        catch (MockFailure failure)
        {
            outgoing.call.Fail(Errors.Describe(failure.InnerException!));
            throw;
        }
        UnderWay[id] = outgoing;
    }

    private Outgoing(HttpRequestMessage request, Uri url)
    {
        this.request = request;
        this.url = url;
        content = request.Content;
        version = request.Version;
        policy = request.VersionPolicy;
        headers = Headers.Of(request);
        grpc = GrpcCall.Of(request, Lines.OfCall);
        if (grpc != null)
        {
            call = grpc.Told;
            // A token may have been added since.
            if (!headers.IsSame(grpc.Headers)) call.Request(headers);
            return;
        }
        rule = Rule.For(request.Method.Method, url.AbsoluteUri);
        call = new Call(request.Method.Method, url.AbsoluteUri, headers, new Message().Add("stack", Lines.OfCall()).Add("mocked", rule?.Id).Add("mockAction", rule?.Action));
    }

    /// <summary>Put into the request what tells of its body, and what a mock rule wants.</summary>
    private void Divert()
    {
        // A WebSocket over HTTP/2: what goes over that isn't a body.
        if (request.Method.Method == "CONNECT") return;
        var refused = rule?.Action == "fail" ? new MockFailure(rule.Refused()) : null;
        if (refused != null && rule!.Delay == 0) throw refused;
        if (content != null || rule is { Delay: > 0 })
        {
            var body = new Upload(content, grpc?.Sent ?? (data => call.RequestBody(data)), rule?.Delay ?? 0, refused?.InnerException);
            // With HTTP/2 a client can read an answer while it still sends, except for bodies that it has as a whole.
            // It doesn't say so to others.
            request.Content = content == null || !IsDuplex(content) ? new Whole(body) : new Streamed(body);
            if (content == null && Headers.SaysThatThereIsNoBody(request)) request.Content.Headers.ContentLength = 0;
        }
        if (rule == null || rule.Action == "delay") return;
        request.RequestUri = rule.Url;
        request.Version = HttpVersion.Version11;
        request.VersionPolicy = HttpVersionPolicy.RequestVersionOrLower;
    }

    private static readonly PropertyInfo? AllowDuplex = typeof(HttpContent).GetProperty("AllowDuplex", BindingFlags.Instance | BindingFlags.NonPublic);

    private static bool IsDuplex(HttpContent content) => AllowDuplex?.GetValue(content) is not false;

    private void Restore()
    {
        // The app may have disposed of it by now.
        if (request.Content != content) request.Content = content;
        if (request.RequestUri != url) request.RequestUri = url;
        if (request.Version != version) request.Version = version;
        if (request.VersionPolicy != policy) request.VersionPolicy = policy;
    }

    private void Ended(HttpResponseMessage? response)
    {
        Quiet.Run(Restore);
        // By now it has the credentials that HttpClient adds, and what lets a trace go on in the backend.
        var now = Headers.Of(request);
        if (!now.IsSame(headers)) call.Request(now);
        if (response == null)
        {
            if (grpc != null) grpc.Failed(error);
            else call.Fail(error == null ? Errors.Canceled : Errors.Describe(error));
            return;
        }
        var isHttp2 = response.Version.Major == 2;
        var received = new Headers().Add(response.Headers).Add(response.Content.Headers);
        call.Response((int)response.StatusCode, isHttp2 ? "" : response.ReasonPhrase, received, isHttp2);
        grpc?.Answered(received);
        var download = new Download(response, call, grpc);
        if (response.StatusCode == HttpStatusCode.SwitchingProtocols || request.Method == HttpMethod.Head || request.Method.Method == "CONNECT" || download.IsEmpty) download.Complete();
        else response.Content = new Watched(response.Content, download);
    }
}
