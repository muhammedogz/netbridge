using System.Diagnostics;
using System.Diagnostics.Tracing;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Runtime.CompilerServices;

namespace Netbridge;

/// <summary>The lines of code a call is made from.</summary>
internal static class Lines
{
    /// <summary>
    /// Those that the client was asked at. When the request goes out it may be too late to look: since .NET 10 the first
    /// one of a client goes to another thread, a handler may have waited for a token, and a redirect is sent again.
    /// </summary>
    private static readonly AsyncLocal<List<object>?> Asked = new();

    public static List<object> OfCall() => Asked.Value ?? OfApp();

    /// <summary>.NET tells of a request in two ways. Only this one comes before anything else happens to it.</summary>
    private sealed class Requests : EventListener
    {
        protected override void OnEventSourceCreated(EventSource source)
        {
            if (source.Name == "System.Net.Http") EnableEvents(source, EventLevel.Informational);
        }

        protected override void OnEventWritten(EventWrittenEventArgs happened) => Quiet.Run(() =>
        {
            if (happened.EventName == "RequestStart") Asked.Value = OfApp();
        });
    }

    private static EventListener? listener;

    public static void Watch() => listener = new Requests();

    /// <summary>Lines of the app to keep.</summary>
    private const int MaxLines = 5;

    /// <summary>What belongs to .NET, or sends what others ask it to.</summary>
    private static readonly string[] Clients = { "System", "Microsoft", "netstandard", "mscorlib", "Grpc", "Google.Protobuf", "Polly", "Refit", "RestSharp", "Flurl", "OpenTelemetry", "netbridge-agent" };

    private static bool IsClient(string assembly) => Array.Exists(Clients, one => assembly.StartsWith(one, StringComparison.Ordinal) && (assembly.Length == one.Length || assembly[one.Length] == '.'));

    private static bool IsGenerated(string file) => file.Contains("/obj/") || file.Contains(@"\obj\");

    /// <summary>An assembly, and what its .pdb says of the lines in there.</summary>
    private sealed class Code
    {
        public readonly MetadataReader? Symbols;
        /// <summary>Whether the files it was built from are on this machine.</summary>
        public readonly bool HasSources;
        /// <summary>Packages are built somewhere else, and most say so with a path that can't exist.</summary>
        public readonly bool IsFromElsewhere;
        public readonly bool IsOfClient;

        public Code(Assembly assembly)
        {
            IsOfClient = IsClient(assembly.GetName().Name ?? "");
            if (assembly.IsDynamic || assembly.Location == "") return;
            // Of .NET itself there is nothing to be found, and it has a lot of assemblies.
            if (IsOfClient && Path.GetDirectoryName(assembly.Location) == Path.GetDirectoryName(typeof(object).Assembly.Location)) return;
            try
            {
                using var image = new PEReader(new MemoryStream(File.ReadAllBytes(assembly.Location)));
                // The file itself stays closed, or the next build could not replace it on Windows.
                if (!image.TryOpenAssociatedPortablePdb(assembly.Location, file => File.Exists(file) ? new MemoryStream(File.ReadAllBytes(file)) : null, out var provider, out _)) return;
                Symbols = provider!.GetMetadataReader();
                var files = Symbols.Documents.Select(document => Symbols.GetString(Symbols.GetDocument(document).Name)).ToList();
                HasSources = files.Exists(File.Exists);
                IsFromElsewhere = files.Exists(file => file.StartsWith("/_"));
            }
            catch (Exception error) when (error is IOException or BadImageFormatException or UnauthorizedAccessException)
            {
                // Then there are no lines.
            }
        }
    }

    /// <summary>It holds on to none of them: an app can unload the assemblies of a plugin.</summary>
    private static readonly ConditionalWeakTable<Assembly, Code> Known = new();
    private static readonly Lazy<bool> IsWithSources = new(() => Assembly.GetEntryAssembly() is not { } entry || CodeOf(entry).HasSources);

    private static Code CodeOf(Assembly assembly) => Known.GetValue(assembly, one => new Code(one));

    /// <summary>An app that was built somewhere else, as in a container, has no sources around either. Then its paths have to do.</summary>
    private static bool IsOfApp(Code code) => code.Symbols != null && (IsWithSources.Value ? code.HasSources : !code.IsFromElsewhere && !code.IsOfClient);

    /// <summary>The app's lines on the way to a call, the innermost first. Without any, the package that makes it.</summary>
    public static List<object> OfApp()
    {
        var own = new List<object>();
        object? guest = null;
        (string, int)? last = null;
        foreach (var frame in new StackTrace(false).GetFrames())
        {
            var method = frame.GetMethod();
            var type = method?.DeclaringType;
            if (method == null || type == null) continue;
            // An async method that goes on after an `await`: what is below it on the stack didn't call it.
            if (type.Namespace == "System.Runtime.CompilerServices" && type.Name.Contains("StateMachineBox")) break;
            var code = CodeOf(type.Assembly);
            if (IsOfApp(code))
            {
                // What a build has generated, for gRPC or Refit, only passes on what the app asks for.
                if (LineOf(code, method, frame.GetILOffset()) is not var (file, line) || IsGenerated(file)) continue;
                // A lambda, and what called it in that same line.
                if (last == (file, line)) own.RemoveAt(own.Count - 1);
                else if (own.Count == MaxLines) break;
                last = (file, line);
                own.Add(new Message().Add("file", file).Add("line", line).Add("name", NameOf(method, type)));
            }
            else if (guest == null && !code.IsOfClient)
            {
                guest = new Message().Add("file", FileOf(type.Assembly)).Add("name", NameOf(method, type));
            }
        }
        if (own.Count == 0 && guest != null) own.Add(guest);
        return own;
    }

    /// <summary>What was published as a single file has no file of its own.</summary>
    private static string FileOf(Assembly assembly) => assembly.Location is { Length: > 0 } file ? file : assembly.GetName().Name + ".dll";

    private static (string File, int Line)? LineOf(Code code, MethodBase method, int offset)
    {
        var symbols = code.Symbols!;
        var handle = MetadataTokens.MethodDebugInformationHandle(method.MetadataToken & 0xffffff);
        var info = symbols.GetMethodDebugInformation(handle);
        if (info.SequencePointsBlob.IsNil) return null;
        (string, int)? found = null;
        foreach (var point in info.GetSequencePoints())
        {
            if (point.Offset > offset && found != null) break;
            if (!point.IsHidden) found = (symbols.GetString(symbols.GetDocument(point.Document).Name), point.StartLine);
        }
        return found;
    }

    /// <summary>
    /// The name as it is in the code. The compiler makes a class of an async method, `&lt;Find&gt;d__1` with a method
    /// `MoveNext`, and puts a lambda or a local function into `&lt;Find&gt;b__0`.
    /// </summary>
    private static string? NameOf(MethodBase method, Type type)
    {
        var name = method.Name;
        while (type.Name.StartsWith('<') && type.DeclaringType != null)
        {
            if (!type.Name.StartsWith("<>")) name = type.Name;
            type = type.DeclaringType;
        }
        // `<<Main>$>g__Find|0_1` is a local function, `<<Main>$>b__0` a lambda.
        var (local, end) = (name.IndexOf(">g__", StringComparison.Ordinal), name.IndexOf('|'));
        name = local >= 0 && end > local ? name[(local + 4)..end] : name.Split(new[] { '<', '>', '$' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? name;
        // The code of a file without a class of its own.
        if (name == "Main") return null;
        var arity = type.Name.IndexOf('`');
        return $"{(arity < 0 ? type.Name : type.Name[..arity])}.{name.TrimStart('.')}";
    }
}
