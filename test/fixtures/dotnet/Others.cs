using System.Diagnostics;
using System.Net;
using System.Text;

namespace Fixtures;

/// <summary>Many calls at the same time. Prints how many got the answer that was meant for them.</summary>
public static class Storm
{
    public static async Task<int> Run(string[] args)
    {
        using var client = new HttpClient();
        var right = 0;
        await Parallel.ForEachAsync(Enumerable.Range(0, 300), new ParallelOptions { MaxDegreeOfParallelism = 32 }, async (i, token) =>
        {
            using var response = await client.PostAsync($"{Cases.Origin}/echo?n={i}", new StringContent($"body {i}"), token);
            if (await response.Content.ReadAsStringAsync(token) == $"{{\"echoed\":\"body {i}\"}}") Interlocked.Increment(ref right);
        });
        Console.WriteLine(right);
        return 0;
    }
}

/// <summary>A body of that many bytes, there and back.</summary>
public static class Long
{
    public static async Task<int> Run(string[] args)
    {
        using var client = new HttpClient();
        using var response = await client.PostAsync($"{Cases.Origin}/echo", new ByteArrayContent(Encoding.ASCII.GetBytes(new string('x', int.Parse(args[0])))));
        Console.WriteLine((await response.Content.ReadAsByteArrayAsync()).Length);
        return 0;
    }
}

/// <summary>A call, two more once there is a line to read, and it ends with another one. The bodies have as many bytes as asked for.</summary>
public static class Slow
{
    public static async Task<int> Run(string[] args)
    {
        using var client = new HttpClient();
        var body = Encoding.ASCII.GetBytes(new string('x', int.Parse(args[0])));
        async Task<string> Call(string name)
        {
            try
            {
                using var response = await client.PostAsync($"{Cases.Origin}/echo?{name}", new ByteArrayContent(body));
                return $"{(int)response.StatusCode}";
            }
            catch (HttpRequestException error)
            {
                return error.Message;
            }
        }
        Console.WriteLine(await Call("mocked"));
        Console.ReadLine();
        var watch = Stopwatch.StartNew();
        // If each of them waited for netbridge, that would be four seconds.
        Console.WriteLine($"{await Call("two")} {await Call("three")} {(watch.ElapsedMilliseconds > 3500 ? "late" : "at once")}");
        Console.ReadLine();
        return 0;
    }
}

/// <summary>A call, and five more once there is a file called `gone`. It writes what comes of them to a file, as nobody may be there to read it.</summary>
public static class GoesOn
{
    public static async Task<int> Run(string[] args)
    {
        using var client = new HttpClient();
        async Task<int> Call() => (int)(await client.GetAsync($"{Cases.Origin}/json?mocked")).StatusCode;
        static void Tell(object text) => File.AppendAllText("told", $"{text}\n");
        Tell(await Call());
        for (var i = 0; i < 3000 && !File.Exists("gone"); i++) await Task.Delay(10);
        var watch = Stopwatch.StartNew();
        Tell(string.Join(" ", new[] { await Call(), await Call(), await Call(), await Call(), await Call() }));
        Tell(watch.ElapsedMilliseconds < 5000 ? "at once" : "late");
        return 0;
    }
}

/// <summary>Asks netbridge itself for the calls that it knows.</summary>
public static class Own
{
    public static async Task<int> Run(string[] args)
    {
        using var client = new HttpClient();
        foreach (var host in new[] { "localhost", "127.0.0.1" }) Console.WriteLine(await client.GetStringAsync($"http://{host}:{Environment.GetEnvironmentVariable("NETBRIDGE_PORT")}/api/requests"));
        return 0;
    }
}

/// <summary>A server on the port that is asked for, until it is told to stop.</summary>
public static class Serve
{
    public static async Task<int> Run(string[] args)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls($"http://127.0.0.1:{args[0]}");
        await using var app = builder.Build();
        var client = new HttpClient();
        app.MapGet("/now", async () => await client.GetStringAsync($"{Cases.Origin}/json"));
        app.MapGet("/twice", async () => await client.GetStringAsync($"{Cases.Origin}/terse") + await client.GetStringAsync($"{Cases.Origin}/gzip"));
        app.MapMethods("/nothing", new[] { "GET", "HEAD" }, async context =>
        {
            await client.GetStringAsync($"{Cases.Origin}/json");
            context.Response.StatusCode = 204;
        });
        await app.RunAsync();
        return 0;
    }
}

/// <summary>What the app gets from a server that says something odd.</summary>
public static class Odd
{
    public static async Task<int> Run(string[] args)
    {
        using var client = new HttpClient();
        foreach (var path in new[] { "more", "cut", "chunks", "nonsense", "switch", "silent" })
        {
            Console.WriteLine($"{path} {await Cases.ErrorOf(async () => Console.Write(await client.GetStringAsync($"http://127.0.0.1:{args[0]}/{path}") + " "))}");
        }
        return 0;
    }
}
