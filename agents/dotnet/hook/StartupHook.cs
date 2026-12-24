using System;
using System.IO;
using System.Reflection;

/// <summary>
/// What DOTNET_STARTUP_HOOKS names. .NET looks for a class of this name in there and calls it before the app's Main.
/// It only loads the agent, where that can work: an error in here would keep the app from starting.
/// </summary>
internal static class StartupHook
{
    /// <summary>The agent needs what came with this one.</summary>
    private const int OldestVersion = 6;

    public static void Initialize()
    {
        try
        {
            if (Environment.Version.Major < OldestVersion || string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NETBRIDGE_PORT"))) return;
            if (!IsOfSdk(AppContext.BaseDirectory))
            {
                InAgent("Agent", "Start");
                return;
            }
            // Someone has this start an app with other hooks. What comes after `--` is for the app.
            var args = Environment.GetCommandLineArgs();
            var at = Array.FindIndex(args, arg => arg == "--" || arg.StartsWith("DOTNET_STARTUP_HOOKS="));
            if (at > 0 && args[at - 1] is "-e" or "--environment" && !args[at].Contains(Self)) InAgent("Restart", "With", at, args[at] + Path.PathSeparator + Self);
        }
        catch (Exception error)
        {
            Trouble(error);
        }
    }

    private static void Trouble(Exception error)
    {
        if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NETBRIDGE_DEBUG"))) Console.Error.WriteLine("[netbridge] the .NET agent did not start: " + error);
    }

    private static string Self => typeof(StartupHook).Assembly.Location;

    private static void InAgent(string type, string method, params object[] args) =>
        Assembly.LoadFrom(Path.Combine(Path.GetDirectoryName(Self)!, "netbridge-agent.dll")).GetType("Netbridge." + type)!.GetMethod(method)!.Invoke(null, args);

    /// <summary>
    /// `dotnet run` and `dotnet watch` are programs on .NET too, and so are the compiler and NuGet, which they start.
    /// What those download isn't the app's.
    /// </summary>
    private static bool IsOfSdk(string folder)
    {
        // As in /usr/share/dotnet/sdk/10.0.101/Roslyn/bincore/.
        for (string? up = Path.GetDirectoryName(folder); up != null; up = Path.GetDirectoryName(up))
        {
            if (Path.GetFileName(Path.GetDirectoryName(up)) == "sdk" && File.Exists(Path.Combine(up, "dotnet.dll"))) return true;
        }
        return false;
    }
}
