using System;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;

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
            if (Environment.Version.Major < OldestVersion || string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NETBRIDGE_PORT")) || IsOfSdk(AppContext.BaseDirectory)) return;
            var folder = Path.GetDirectoryName(typeof(StartupHook).Assembly.Location);
            Assembly.LoadFrom(Path.Combine(folder!, "netbridge-agent.dll")).GetType("Netbridge.Agent")!.GetMethod("Start")!.Invoke(null, null);
        }
        catch (Exception error)
        {
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NETBRIDGE_DEBUG"))) Console.Error.WriteLine("[netbridge] the .NET agent did not start: " + error);
        }
    }

    /// <summary>
    /// `dotnet run` and `dotnet watch` are programs on .NET too, and so are the compiler and NuGet, which they start.
    /// What those download isn't the app's.
    /// </summary>
    private static bool IsOfSdk(string folder)
    {
        var sdk = Regex.Match(folder, @"^.*[\\/]sdk[\\/]\d+\.\d+\.\d+[^\\/]*[\\/]");
        return sdk.Success && File.Exists(Path.Combine(sdk.Value, "dotnet.dll"));
    }
}
