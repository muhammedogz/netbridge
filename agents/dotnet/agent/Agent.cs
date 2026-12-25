using System.Diagnostics;
using System.Reflection;

namespace Netbridge;

/// <summary>
/// netbridge in a .NET process: tells the collector about its HTTP calls, in the way that docs/agents.md describes.
///
/// One rule goes for everything in here: the app must not notice. Whatever goes wrong in this code, a call is made as
/// if it weren't there.
///
/// Nothing is patched. .NET tells whoever asks what it does, through a DiagnosticListener. HttpClient hands out its
/// request before it sends it and its response before the app gets it, for each redirect too, and ASP.NET Core does
/// the same with the requests it receives. All clients are built on HttpClient, also HttpWebRequest.
/// </summary>
public static class Agent
{
    private static IDisposable? listeners;

    /// <summary>Every program on .NET comes by here, and most make no call. All that takes time waits for the first one.</summary>
    public static void Start()
    {
        if (listeners != null) return; // the hook is there twice
        listeners = DiagnosticListener.AllListeners.Subscribe(new Listeners());
        AppDomain.CurrentDomain.AssemblyLoad += Loaded;
    }

    private static void Loaded(object? sender, AssemblyLoadEventArgs loaded)
    {
        var name = loaded.LoadedAssembly.GetName().Name;
        if (name == "System.Net.Http") Quiet.Run(Lines.Watch);
        // They aren't built on HttpClient's own handler, so nobody tells of their calls. .NET loads them once the app has use for them.
        if (name is "System.Net.Http.WinHttpHandler" or "Grpc.Core") Quiet.Run(() => Unseen(name));
    }

    /// <summary>.NET is in the middle of loading something, which mustn't wait for the collector.</summary>
    private static void Unseen(string client) =>
        new Thread(() => Quiet.Run(() => Link.Send(new Message().Add("kind", "unseen").Add("client", client)))) { IsBackground = true, Name = "netbridge" }.UnsafeStart();

    /// <summary>The names of the events that are of use, and who gets them.</summary>
    private static (Action<string, object> Tell, string[] Events)? UseOf(string listener) => listener switch
    {
        // To listen to the newer ones has HttpClient start an Activity, and send a `traceparent` header along with it.
        "HttpHandlerDiagnosticListener" => (Outgoing.On, new[] { "System.Net.Http.Request", "System.Net.Http.Response", "System.Net.Http.Exception" }),
        "Microsoft.AspNetCore" => (AspNet.On, new[] { "Microsoft.AspNetCore.Hosting.BeginRequest", "Microsoft.AspNetCore.Hosting.EndRequest", "Microsoft.AspNetCore.Hosting.UnhandledException" }),
        "Microsoft.Extensions.Hosting" => (Hosting.On, new[] { "HostBuilt" }),
        _ => null,
    };

    private sealed class Listeners : IObserver<DiagnosticListener>
    {
        public void OnCompleted() { }
        public void OnError(Exception error) { }
        public void OnNext(DiagnosticListener listener) => Quiet.Run(() =>
        {
            if (listener.Name == "Grpc.Net.Client") listener.Subscribe(new Events((_, _) => { }), (name, request, _) => GrpcCall.Asks(name, request));
            if (UseOf(listener.Name) is not var (tell, events)) return;
            listener.Subscribe(new Events(tell), name => Array.IndexOf(events, name) >= 0);
            if (tell != Hosting.On) Link.GetReady();
        });
    }

    private sealed class Events : IObserver<KeyValuePair<string, object?>>
    {
        private readonly Action<string, object> tell;
        public Events(Action<string, object> tell) => this.tell = tell;
        public void OnCompleted() { }
        public void OnError(Exception error) { }

        public void OnNext(KeyValuePair<string, object?> happened)
        {
            try
            {
                tell(happened.Key, happened.Value!);
            }
            catch (Exception error)
            {
                Quiet.Trouble(error);
            }
        }
    }
}

/// <summary>The end of the process.</summary>
internal static class End
{
    private static readonly EventHandler Handler = (_, _) => Quiet.Run(() => Link.Close(IsLast));
    private static bool isWatched;

    /// <summary>There is something that the collector is to know before.</summary>
    public static void Watch()
    {
        if (isWatched) return;
        isWatched = true;
        AppDomain.CurrentDomain.ProcessExit += Handler;
        AppDomain.CurrentDomain.UnhandledException += (_, _) => Quiet.Run(Link.WriteAll);
    }

    /// <summary>
    /// Handlers run in the order they came in. One of the app may still make calls, or wait until all it does is done.
    /// Who else there is .NET doesn't say.
    /// </summary>
    private static bool IsLast =>
        typeof(AppContext).GetField("ProcessExit", BindingFlags.Static | BindingFlags.NonPublic)?.GetValue(null) is EventHandler all && all.GetInvocationList()[^1] == (Delegate)Handler;
}

internal static class Quiet
{
    private static readonly bool IsDebug = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NETBRIDGE_DEBUG"));

    public static void Run(Action action)
    {
        try
        {
            action();
        }
        catch (Exception error)
        {
            Trouble(error);
        }
    }

    /// <summary>Called in place of an error, which would be the app's to handle.</summary>
    public static void Trouble(Exception error)
    {
        // It was meant for the app, whose thread this is.
        if (error is ThreadInterruptedException) Thread.CurrentThread.Interrupt();
        if (IsDebug) Console.Error.WriteLine("[netbridge] error in the .NET agent\n" + error);
    }
}
