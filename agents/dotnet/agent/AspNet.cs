using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Hosting;

namespace Netbridge;

/// <summary>
/// Requests that the app's own server receives. The app is called in the context of the request, so that the collector
/// can tell which calls it made for it.
/// </summary>
internal static class AspNet
{
    /// <summary>What was told of the request that a context has. The server uses it again for the next one.</summary>
    private static readonly ConditionalWeakTable<HttpContext, Call> Requests = new();

    public static void On(string name, object happened)
    {
        var context = (HttpContext)happened.GetType().GetProperty("httpContext")!.GetValue(happened)!;
        if (name.EndsWith("BeginRequest"))
        {
            var call = Begin(context);
            Requests.AddOrUpdate(context, call);
            // The server goes on from here to the app, and the app takes it along.
            Call.Inbound.Value = call;
        }
        else if (Requests.TryGetValue(context, out var call))
        {
            Requests.Remove(context);
            var error = happened.GetType().GetProperty("exception")?.GetValue(happened) as Exception;
            End(context, call, error);
            Call.Inbound.Value = null;
        }
    }

    private static Call Begin(HttpContext context)
    {
        var request = context.Request;
        var port = context.Connection.LocalPort;
        Hosting.Listens(port);
        // As it came, if there is one.
        var path = context.Features.Get<IHttpRequestFeature>()?.RawTarget;
        if (string.IsNullOrEmpty(path) || path[0] != '/') path = $"{request.PathBase.ToUriComponent()}{request.Path.ToUriComponent()}{request.QueryString.ToUriComponent()}";
        var host = request.Host.HasValue ? request.Host.Value : $"localhost:{port}";
        var more = new Message().Add("source", "inbound").Add("http2", request.Protocol == "HTTP/2" ? true : null);
        return new Call(request.Method, $"{request.Scheme}://{host}{path}", Copy(request.Headers), more);
    }

    private static Headers Copy(IHeaderDictionary from)
    {
        var headers = new Headers();
        foreach (var (name, values) in from)
        {
            foreach (var value in values) headers.Add(name, value ?? "");
        }
        return headers;
    }

    private static void End(HttpContext context, Call call, Exception? error)
    {
        if (error != null)
        {
            call.Fail(Errors.Describe(error));
            return;
        }
        var response = context.Response;
        if (context.RequestAborted.IsCancellationRequested && !response.HasStarted)
        {
            call.Fail("closed before the response was complete");
            return;
        }
        var headers = Copy(response.Headers);
        var trailers = context.Features.Get<IHttpResponseTrailersFeature>()?.Trailers is { } given ? Copy(given) : new Headers();
        call.Response(response.StatusCode, "", headers, isHttp2: false);
        call.End(trailers: trailers, grpc: GrpcCall.OutcomeIn(trailers) ?? GrpcCall.OutcomeIn(headers));
    }
}

/// <summary>The ports that the app listens on.</summary>
internal static class Hosting
{
    private static readonly ConcurrentDictionary<int, bool> Told = new();

    public static void On(string name, object happened)
    {
        if (happened is not IHost host) return;
        // What the app has registered is made when it is asked for the first time, which is not for us to do.
        if (host.Services.GetService(typeof(IHostApplicationLifetime)) is not IHostApplicationLifetime lifetime) return;
        lifetime.ApplicationStarted.Register(() => Quiet.Run(() => Started(host)));
    }

    private static void Started(IHost host)
    {
        // This class is there only if the app has ASP.NET Core.
        if (Type.GetType("Microsoft.AspNetCore.Hosting.Server.IServer, Microsoft.AspNetCore.Hosting.Server.Abstractions") != null) Server(host);
    }

    private static void Server(IHost host)
    {
        var addresses = (host.Services.GetService(typeof(IServer)) as IServer)?.Features.Get<IServerAddressesFeature>()?.Addresses;
        foreach (var address in addresses ?? Array.Empty<string>())
        {
            var end = address.TrimEnd('/');
            if (int.TryParse(end[(end.LastIndexOf(':') + 1)..], out var port)) Listens(port);
        }
    }

    /// <summary>The collector wants to know of them.</summary>
    public static void Listens(int port)
    {
        if (port > 0 && Told.TryAdd(port, true)) Link.Send(new Message().Add("kind", "listen").Add("pid", Environment.ProcessId).Add("port", port));
    }
}
