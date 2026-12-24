using System.Reflection;

namespace Fixtures;

/// <summary>
/// Has the methods of the agent fail, one after the other, and compares what the app sees in the cases with what it
/// sees otherwise. The agent for this is one that Weaver has gone over: `app faults [part] [of parts]`.
/// </summary>
public static class Faults
{
    /// <summary>
    /// The app's own way leads through these. They pass on what they are given, put back what was changed, or have
    /// nothing in them that isn't within Quiet.
    /// </summary>
    private static readonly string[] InTheWay =
    {
        "Upload.", "Streamed.", "Whole.", "Watched.", "WatchedReads.", "WatchedWrites.", "Quiet.", "Agent.", "SeenExtensions.",
        "Download.Complete", "Download.Failed", "Download.Dropped", "Outgoing.Ended", "Outgoing.Restore", "GrpcCall.Asks", "<InBackground>",
    };

    /// <summary>They take seconds, or tell of little that the others don't.</summary>
    private static readonly string[] TooSlow = { "GrpcTooLate", "Cancelled", "TooSlow", "Big", "Server" };

    /// <summary>Windows tries a port that nobody listens on for two seconds.</summary>
    private static readonly string[] TooSlowOnWindows = { "Refused", "GrpcRefused" };

    public static async Task<int> Run(string[] args)
    {
        var (part, parts) = args.Length > 1 ? (int.Parse(args[0]), int.Parse(args[1])) : (0, 1);
        var only = args.Length == 1 ? args[0] : null;
        var agent = AppDomain.CurrentDomain.GetAssemblies().First(one => one.GetName().Name == "netbridge-agent");
        var fault = agent.GetType("Netbridge.Fault") ?? throw new InvalidOperationException("this agent can't fail");
        var methods = (string[])fault.GetField("Methods")!.GetValue(null)!;
        FieldInfo current = fault.GetField("Current")!, hits = fault.GetField("Hits")!;
        var names = Cases.All.Keys.Except(TooSlow).Except(OperatingSystem.IsWindows() ? TooSlowOnWindows : Array.Empty<string>()).ToArray();

        async Task<Dictionary<string, string>> See()
        {
            var seen = new Dictionary<string, string>();
            foreach (var name in names)
            {
                // Not on this thread, which would wait too if one does.
                var one = Task.Run(() => Cases.SeenIn(name));
                seen[name] = await Task.WhenAny(one, Task.Delay(10_000)) == one ? await one : "waiting forever";
            }
            return seen;
        }

        // For a person who looks for what goes wrong.
        var isTold = Environment.GetEnvironmentVariable("FAULTS") == "told";
        var expected = await See();
        var (tried, idle) = (0, 0);
        for (var i = 0; i < methods.Length; i++)
        {
            if (only != null ? methods[i] != only : i % parts != part || InTheWay.Any(methods[i].Contains)) continue;
            hits.SetValue(null, 0);
            current.SetValue(null, i + 1);
            if (isTold) Console.WriteLine(methods[i]);
            var seen = await See();
            current.SetValue(null, 0);
            tried++;
            if ((int)hits.GetValue(null)! == 0) idle++;
            if (isTold) Console.WriteLine($"{methods[i]}: {hits.GetValue(null)} times");
            foreach (var name in names)
            {
                if (seen[name] != expected[name]) Console.WriteLine($"{methods[i]} fails: {name} is {seen[name]}, not {expected[name]}");
            }
        }
        var after = await See();
        Console.WriteLine($"tried {tried} methods, {idle} of them are not called in the cases{(names.All(name => after[name] == expected[name]) ? "" : ", and left something broken")}");
        return 0;
    }
}
