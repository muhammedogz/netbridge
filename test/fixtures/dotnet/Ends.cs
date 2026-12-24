using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Fixtures;

/// <summary>Makes a call, and then ends in the way that is asked for.</summary>
public static class Ends
{
    private static readonly HttpClient Client = new();

    private static string Call(string name)
    {
        using var response = Client.Send(new HttpRequestMessage(HttpMethod.Get, $"{Cases.Origin}/json?{name}"));
        return new StreamReader(response.Content.ReadAsStream()).ReadToEnd();
    }

    public static async Task<int> Run(string[] args)
    {
        await Client.GetStringAsync($"{Cases.Origin}/json?before");
        switch (args[0])
        {
            case "WithACode":
                return 5;
            case "ByExit":
                Environment.Exit(6);
                break;
            case "ByAnError":
                // The stack has paths and numbers of its own.
                Console.SetError(TextWriter.Null);
                throw new InvalidOperationException("not handled");
            case "ByAnErrorWithACall":
                AppDomain.CurrentDomain.UnhandledException += (_, _) => Call("in-the-crash");
                throw new InvalidOperationException("not handled");
            case "AtOnce":
                Environment.FailFast("no more");
                break;
            case "ByASignal":
                using (var kill = Process.Start("kill", $"-{args[1]} {Environment.ProcessId}")) await Task.Delay(30_000);
                break;
            case "WithCallsAtTheEnd":
                AppDomain.CurrentDomain.ProcessExit += (_, _) => Call("at-the-end");
                AppDomain.CurrentDomain.ProcessExit += (_, _) => Call("at-the-very-end");
                break;
            case "WithWorkToFinish":
                // As a worker does it that is told to stop.
                var work = Client.GetStringAsync($"{Cases.Origin}/slow?times=3&under-way");
                AppDomain.CurrentDomain.ProcessExit += (_, _) =>
                {
                    work.Wait();
                    Call("the-last");
                };
                await Task.Delay(100);
                Environment.Exit(7);
                break;
            case "WithACallThatGoesOn":
                _ = await Client.GetStreamAsync($"{Cases.Origin}/slow?goes-on");
                break;
            case "WithACallNobodyWaitsFor":
                _ = Client.GetStringAsync($"{Cases.Origin}/slow?forgotten");
                await Task.Delay(1000);
                break;
        }
        return 0;
    }
}
