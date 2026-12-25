using System.Reflection;
using Fixtures;

// app.dll <what> [arguments]: `cases`, `mocks`, `ends`, `faults` or `unseen`, each a class with a Run().
var run = Type.GetType($"Fixtures.{args[0]}", throwOnError: true, ignoreCase: true)!.GetMethod("Run", BindingFlags.Static | BindingFlags.Public)!;
return await (Task<int>)run.Invoke(null, new object[] { args[1..] })!;

/// <summary>For the tests with a startup hook of somebody else.</summary>
internal static class StartupHook
{
    public static void Initialize()
    {
        Environment.SetEnvironmentVariable("HOOKED", "yes");
        Console.Write("hooked\n");
    }
}
