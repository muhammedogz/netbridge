using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Netbridge;

/// <summary>
/// `dotnet watch` has a startup hook of its own for hot reload. It has `dotnet run` start the app with that one alone,
/// where it means to add it to those that there are: https://github.com/dotnet/sdk/issues/56467. So that `dotnet run`,
/// which gets the hooks as an argument, starts once more here with ours among them.
/// </summary>
public static class Restart
{
    /// <summary>`hooks`: the argument, as it is and as it is to be. Only the end of the process comes back from here.</summary>
    public static void With(string hooks, string allHooks)
    {
        if (Environment.ProcessPath is not { } dotnet) return;
        // The first one is dotnet.dll, which that program finds by itself.
        var args = Environment.GetCommandLineArgs()[1..];
        args[Array.IndexOf(args, hooks)] = allHooks;
        if (!OperatingSystem.IsWindows())
        {
            // The process stays the one that `dotnet watch` has started. Should it fail, all goes on without netbridge.
            Execute(dotnet, args.Prepend(dotnet).Append(null).ToArray());
            return;
        }
        var start = new ProcessStartInfo(dotnet) { UseShellExecute = false };
        foreach (var arg in args) start.ArgumentList.Add(arg);
        // Ctrl+C is for all that share the console. This one ends when the other has.
        Console.CancelKeyPress += (_, pressed) => pressed.Cancel = true;
        using var process = Process.Start(start)!;
        process.WaitForExit();
        Environment.Exit(process.ExitCode);
    }

    [DllImport("libc", EntryPoint = "execv")]
    private static extern int Execute(string path, string?[] args);
}
