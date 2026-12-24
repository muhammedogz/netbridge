using System.Net.Http;
using System.Net.Sockets;
using System.Text.Json;

namespace Netbridge;

/// <summary>A mock rule. The collector has them, and sends a new list whenever they change. It also knows how to answer for one.</summary>
internal sealed class Rule
{
    private readonly bool isEnabled, isExact;
    private readonly string method, pattern;
    private readonly string? fail;

    public string Id { get; }
    /// <summary>`response` and `fail` keep a call from the real backend, `delay` holds the answer back.</summary>
    public string Action { get; }
    /// <summary>How long the answer is held back, in milliseconds.</summary>
    public int Delay { get; }

    private Rule(JsonElement json)
    {
        JsonElement? Get(string name) => json.TryGetProperty(name, out var value) && value.ValueKind is not (JsonValueKind.Null or JsonValueKind.False) ? value : null;
        Id = json.GetProperty("id").GetString()!;
        isEnabled = Get("enabled") != null;
        isExact = Get("exact") != null;
        method = Get("method")?.GetString() ?? "";
        pattern = json.GetProperty("url").GetString()!;
        fail = Get("fail")?.GetString();
        Delay = (int)(Get("delayMs")?.GetDouble() ?? 0);
        Action = !string.IsNullOrEmpty(fail) ? "fail" : Get("response") != null ? "response" : "delay";
    }

    /// <summary>Most of the time there are none, and nothing that reads JSON has to be loaded.</summary>
    public static Rule[] ListIn(string json) => json == "[]" ? Array.Empty<Rule>() : Parse(json);

    private static Rule[] Parse(string json)
    {
        using var list = JsonDocument.Parse(json);
        return list.RootElement.EnumerateArray().Select(rule => new Rule(rule)).ToArray();
    }

    /// <summary>The first rule that applies to a call.</summary>
    public static Rule? For(string method, string url)
    {
        var rule = Link.Rules().FirstOrDefault(one => one.Matches(method.ToUpperInvariant(), url));
        // The app would get an error of ours if nobody were there to answer.
        return rule is { Action: not "delay" } && !Link.TakesCalls() ? null : rule;
    }

    private bool Matches(string ofCall, string url)
    {
        if (!isEnabled || (method != "" && method != ofCall)) return false;
        if (isExact) return url == pattern;
        url = url.ToLowerInvariant();
        // `*` is for anything, so that what is between two of them can be looked for from left to right.
        var parts = pattern.ToLowerInvariant().Split('*');
        if (parts.Length == 1) return url.Contains(pattern.ToLowerInvariant(), StringComparison.Ordinal);
        if (!url.StartsWith(parts[0], StringComparison.Ordinal)) return false;
        var at = parts[0].Length;
        foreach (var part in parts[1..^1])
        {
            var found = url.IndexOf(part, at, StringComparison.Ordinal);
            if (found < 0) return false;
            at = found + part.Length;
        }
        return url.Length - at >= parts[^1].Length && url.EndsWith(parts[^1], StringComparison.Ordinal);
    }

    /// <summary>Where the collector answers for this rule. The token could be a header, but then the app would see one more in its request.</summary>
    public Uri Url => new($"http://127.0.0.1:{Link.Port}/__mock/{Uri.EscapeDataString(Id)}?token={Uri.EscapeDataString(Link.Token)}");

    /// <summary>What a call fails with if the rule says so.</summary>
    public Exception Refused()
    {
        var reason = new SocketException((int)SocketError.ConnectionRefused);
        return Errors.Http($"{reason.Message} ({fail})", reason);
    }
}

internal static class Errors
{
    /// <summary>Since .NET 8 it also says what kind of error it is.</summary>
    private static readonly Func<string, Exception, HttpRequestException>? WithKind = FindWithKind();

    private static Func<string, Exception, HttpRequestException>? FindWithKind()
    {
        var kinds = typeof(HttpRequestException).Assembly.GetType("System.Net.Http.HttpRequestError");
        var make = kinds == null ? null : typeof(HttpRequestException).GetConstructors().FirstOrDefault(one => one.GetParameters().FirstOrDefault()?.ParameterType == kinds);
        if (make == null || make.GetParameters().Length != 4) return null;
        var kind = Enum.Parse(kinds!, "ConnectionError");
        return (message, inner) => (HttpRequestException)make.Invoke(new[] { kind, message, inner, null });
    }

    /// <summary>The error of a connection that can't be made.</summary>
    public static HttpRequestException Http(string message, Exception inner) => WithKind?.Invoke(message, inner) ?? new HttpRequestException(message, inner);

    /// <summary>.NET doesn't tell which of the two it was.</summary>
    public const string Canceled = "TaskCanceledException: the app canceled the call, or its time was up";

    /// <summary>The one that tells the reason. HttpClient wraps it in others, which mostly say to look inside.</summary>
    public static string Describe(Exception error)
    {
        if (error is OperationCanceledException) return Canceled;
        var reason = error;
        for (var inner = error.InnerException; inner != null; inner = inner.InnerException)
        {
            // `Connection refused (127.0.0.1:80)` says more than `Connection refused`.
            if (inner.Message != "" && !reason.Message.Contains(inner.Message)) reason = inner;
        }
        return $"{reason.GetType().Name}: {reason.Message}";
    }
}
