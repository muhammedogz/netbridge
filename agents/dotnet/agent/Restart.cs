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
    /// <summary>With `hooks` as the argument at that place. Only the end of the process comes back from here.</summary>
    public static void With(int place, string hooks)
    {
        if (Environment.ProcessPath is not { } dotnet) return;
        var args = Environment.GetCommandLineArgs();
        args[place] = hooks;
        // The first one is dotnet.dll, which that program finds by itself.
        args = args[1..];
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
        var job = CreateJobObject(IntPtr.Zero, null);
        EndWithThisOne(job, true);
        AssignProcessToJobObject(job, process.Handle);
        process.WaitForExit();
        // What the app has left behind goes on, as it would without netbridge.
        EndWithThisOne(job, false);
        Environment.Exit(process.ExitCode);
    }

    [DllImport("libc", EntryPoint = "execv")]
    private static extern int Execute(string path, string?[] args);

    /// <summary>
    /// If the app takes its time to end, `dotnet watch` ends the process that it has started, and that alone. On Windows
    /// the others would go on. So they are in a job, which is over once nobody has a handle to it.
    /// </summary>
    private static void EndWithThisOne(IntPtr job, bool isSo)
    {
        const int extendedLimits = 9, killOnClose = 0x2000;
        var limits = new Limits { Flags = isSo ? killOnClose : 0 };
        SetInformationJobObject(job, extendedLimits, ref limits, Marshal.SizeOf(limits));
    }

    /// <summary>JOBOBJECT_EXTENDED_LIMIT_INFORMATION.</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        private readonly long processTime, jobTime;
        public int Flags;
        private readonly nint minWorkingSet, maxWorkingSet;
        private readonly int activeProcesses;
        private readonly nint affinity;
        private readonly int priority, scheduling;
        private readonly long reads, writes, others, bytesRead, bytesWritten, bytesOther;
        private readonly nint processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    [DllImport("kernel32", EntryPoint = "CreateJobObjectW", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr security, string? name);

    [DllImport("kernel32")]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);

    [DllImport("kernel32")]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
}
