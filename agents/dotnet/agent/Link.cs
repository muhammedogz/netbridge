using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Netbridge;

/// <summary>
/// The connection to the collector: one POST to /ingest that stays open, with a line of JSON for each message. The
/// answer to it is the list of mock rules, and again that list whenever it changes.
///
/// - Messages go out as they come, so what a process did right before it crashed is known. When the process ends, so
///   does the connection: that tells the collector that calls which are still open won't finish.
/// - The app waits for the collector twice at most, and not for long: with the first call, as there may be a mock rule
///   for it, and when it ends. If the collector is slow to answer, or to take in what there is, a thread writes the rest.
/// </summary>
internal static class Link
{
    public static readonly int Port = int.Parse(Environment.GetEnvironmentVariable("NETBRIDGE_PORT")!);
    public static readonly string Token = Environment.GetEnvironmentVariable("NETBRIDGE_TOKEN") ?? "";

    private static readonly byte[] Head = Encoding.Latin1.GetBytes(string.Join("\r\n",
        "POST /ingest HTTP/1.1",
        $"host: 127.0.0.1:{Port}",
        "content-type: application/x-ndjson",
        $"x-netbridge-token: {Token}",
        // This request lasts as long as the process does.
        "x-netbridge-live: 1",
        "x-netbridge-agent: dotnet",
        "transfer-encoding: chunked",
        // Once it has taken in the last of it, the collector is to close the connection: Close() waits for that.
        "connection: close",
        "\r\n"));

    /// <summary>Milliseconds that connecting may take, and that a message waits for the first answer before a thread does.</summary>
    private const int Patience = 300;
    /// <summary>Milliseconds that a call waits for the first list of rules, and the end of the process for all to be told.</summary>
    private const int LongPatience = 2000;
    /// <summary>Milliseconds until the next try, once the collector is gone. Twice as many after each that failed.</summary>
    private const int Retry = 1000, MaxRetry = 60_000;
    /// <summary>
    /// Bytes that may wait for a slow collector. Past it messages go without their bodies, past twice that not at all:
    /// a tool for debugging must never be the reason why the app runs out of memory.
    /// </summary>
    private const int MaxUnsent = 32 * 1024 * 1024;

    /// <summary>Whoever has it may use the connection. A thread can pass it on to another.</summary>
    private static readonly SemaphoreSlim Lock = new(1, 1);
    private static volatile Socket? socket;
    /// <summary>Whether the first list of rules has come. Only the collector sends one, and nobody else is told anything.</summary>
    private static volatile bool isKnown;
    /// <summary>The app doesn't wait for the collector any longer than until then.</summary>
    private static long waitUntil;
    private static int retry = Retry;
    private static long retryAt = long.MinValue;
    private static volatile bool isEnding, isOver;

    /// <summary>Messages from any thread, and the bytes that go out next.</summary>
    private static readonly Queue<byte[]> Queue = new();
    private static byte[]? next;
    private static int written;
    private static long waiting;

    private static readonly List<byte> Received = new();
    private static volatile Rule[] rules = Array.Empty<Rule>();
    /// <summary>The .proto files that the collector has got over this connection.</summary>
    private static readonly HashSet<string> Files = new();

    private static long Now => Environment.TickCount64;

    /// <summary>Whether that is netbridge itself. An app may read the list of its calls, or change the mock rules.</summary>
    public static bool IsOwn(Uri url) => url.Port == Port && url.IdnHost is "127.0.0.1" or "localhost";

    /// <summary>The app is about to use HttpClient. Connect while it goes on.</summary>
    public static void GetReady()
    {
        if (!Lock.Wait(0)) return;
        var thread = InBackground(() =>
        {
            if (Connect()) Meet(LongPatience);
        });
        if (!thread) Lock.Release();
    }

    /// <summary>Tell the collector something.</summary>
    public static void Send(Message message)
    {
        var unsent = Interlocked.Read(ref waiting);
        if (unsent > 2 * MaxUnsent) return;
        var line = message.ToJson(withBody: unsent <= MaxUnsent);
        var frame = Encoding.UTF8.GetBytes($"{Encoding.UTF8.GetByteCount(line) + 1:x}\r\n{line}\n\r\n");
        Interlocked.Add(ref waiting, frame.Length);
        lock (Queue) Queue.Enqueue(frame);
        Flush();
    }

    /// <summary>Whoever has the lock also takes what others put into the queue. So no thread waits here.</summary>
    private static void Flush()
    {
        while (HasMore() && Lock.Wait(0))
        {
            var isPassedOn = false;
            try
            {
                isPassedOn = !Write();
            }
            finally
            {
                if (!isPassedOn) Lock.Release();
            }
            if (isPassedOn) return;
        }
    }

    private static bool HasMore()
    {
        lock (Queue) return Queue.Count > 0;
    }

    /// <summary>Write what the system takes. False if a thread has the rest, and the lock with it.</summary>
    private static bool Write()
    {
        if (!Connect())
        {
            Discard();
            return true;
        }
        try
        {
            if (Meet(Math.Min(Patience, TimeLeft)) && WriteFor(0)) return true;
            // However long that takes. What comes up in the meantime is in the queue.
            return !InBackground(() => _ = Meet(Timeout.Infinite) && WriteFor(Timeout.Infinite));
        }
        catch (SocketException)
        {
            Disconnect();
            return true;
        }
    }

    /// <summary>Have a thread use the connection, which gives back the lock in the end. False if there can't be another one.</summary>
    private static bool InBackground(Action action)
    {
        var thread = new Thread(() =>
        {
            try
            {
                action();
            }
            catch (SocketException)
            {
                Disconnect();
            }
            catch (Exception error)
            {
                Quiet.Trouble(error);
            }
            finally
            {
                Lock.Release();
            }
            Quiet.Run(Flush);
        }, 256 * 1024) { IsBackground = true, Name = "netbridge" };
        try
        {
            // What the app has in its AsyncLocals isn't for this one.
            thread.UnsafeStart();
            return true;
        }
        catch (Exception error) when (error is ThreadStartException or OutOfMemoryException)
        {
            return false;
        }
    }

    /// <summary>Write all there is. False if the collector doesn't take it in that time.</summary>
    private static bool WriteFor(int patience)
    {
        while (true)
        {
            if (next == null)
            {
                lock (Queue)
                {
                    if (!Queue.TryDequeue(out next)) return true;
                }
                written = 0;
            }
            if (!SendAll(next, ref written, patience)) return false;
            Interlocked.Add(ref waiting, -next.Length);
            next = null;
        }
    }

    private static bool SendAll(byte[] data, ref int from, int patience)
    {
        while (from < data.Length)
        {
            from += socket!.Send(data.AsSpan(from), SocketFlags.None, out var error);
            if (error == SocketError.WouldBlock)
            {
                if (patience == 0 || !WaitFor(SelectMode.SelectWrite, patience)) return false;
            }
            else if (error != SocketError.Success)
            {
                throw new SocketException((int)error);
            }
        }
        return true;
    }

    private static bool WaitFor(SelectMode what, int patience) => socket!.Poll(patience < 0 ? -1 : patience * 1000, what);

    private static void Discard()
    {
        lock (Queue)
        {
            Queue.Clear();
            next = null;
            Interlocked.Exchange(ref waiting, 0);
        }
    }

    /// <summary>Have a connection, if there is a collector. The messages of a process belong into one.</summary>
    private static bool Connect()
    {
        if (socket != null) return true;
        if (isOver || Now < retryAt) return false;
        End.Watch();
        // First of all: once there is a socket, others go by this.
        waitUntil = Now + LongPatience;
        try
        {
            socket = Dial();
            var from = 0;
            if (!SendAll(Head, ref from, Patience)) throw new SocketException((int)SocketError.TimedOut);
        }
        catch (SocketException)
        {
            Disconnect();
            return false;
        }
        Received.Clear();
        lock (Files) Files.Clear();
        return true;
    }

    /// <summary>On Windows it takes two seconds until a port that nobody listens on refuses a connection. That is too long.</summary>
    private static Socket Dial()
    {
        var one = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true, Blocking = false };
        try
        {
            one.Connect(IPAddress.Loopback, Port);
        }
        catch (SocketException error)
        {
            var isUnderWay = error.SocketErrorCode is SocketError.WouldBlock or SocketError.InProgress;
            if (isUnderWay && one.Poll(Patience * 1000, SelectMode.SelectWrite) && one.Connected) return one;
            one.Dispose();
            throw;
        }
        return one;
    }

    private static void Disconnect()
    {
        socket?.Dispose();
        socket = null;
        rules = Array.Empty<Rule>(); // nobody is there who could answer for them
        if (isKnown) retry = Retry;
        retryAt = Now + retry;
        retry = Math.Min(2 * retry, MaxRetry);
        isKnown = false;
        Discard();
    }

    /// <summary>Milliseconds that the app may still wait for the collector.</summary>
    private static int TimeLeft => (int)Math.Max(0, waitUntil - Now);

    /// <summary>Wait for the first list of rules, if it hasn't come yet. False if it doesn't in that time.</summary>
    private static bool Meet(int patience)
    {
        var until = Now + patience;
        while (!isKnown)
        {
            if (!WaitFor(SelectMode.SelectRead, patience < 0 ? patience : (int)Math.Max(0, until - Now))) return false;
            if (!Read()) continue;
            isKnown = true;
            Quiet.Run(Announce);
        }
        return true;
    }

    /// <summary>Take in what the collector sent. True if it was the list of rules.</summary>
    private static bool Read()
    {
        Span<byte> buffer = stackalloc byte[4096];
        var isFound = false;
        while (true)
        {
            var count = socket!.Receive(buffer, SocketFlags.None, out var error);
            if (error == SocketError.WouldBlock) return isFound;
            if (error != SocketError.Success) throw new SocketException((int)error);
            if (count == 0) throw new SocketException((int)SocketError.Disconnecting);
            foreach (var one in buffer[..count])
            {
                if (one != '\n')
                {
                    Received.Add(one);
                    continue;
                }
                var line = Encoding.UTF8.GetString(Received.ToArray());
                Received.Clear();
                if (line.StartsWith('['))
                {
                    rules = Rule.ListIn(line);
                    isFound = true;
                }
                else if (line.StartsWith("HTTP/") && !line.Contains(" 200 "))
                {
                    throw new SocketException((int)SocketError.ConnectionRefused); // that is not the collector
                }
            }
        }
    }

    /// <summary>The mock rules as they are now.</summary>
    public static Rule[] Rules()
    {
        // The first list is waited for, by all threads that make a call.
        if (!Lock.Wait(isKnown ? 0 : socket == null ? LongPatience : TimeLeft)) return rules;
        try
        {
            if (Connect() && Meet(TimeLeft)) Read();
        }
        catch (SocketException)
        {
            Disconnect();
        }
        finally
        {
            Lock.Release();
        }
        Flush();
        return rules;
    }

    /// <summary>
    /// Whether the collector would answer a call for a mock rule. Before it ends, it takes no more connections, but still
    /// listens to those it has.
    /// </summary>
    public static bool TakesCalls()
    {
        try
        {
            using var probe = Dial();
            // One that is reset leaves nothing behind that takes up a port for a while.
            probe.LingerState = new LingerOption(true, 0);
            return true;
        }
        catch (SocketException)
        {
            rules = Array.Empty<Rule>();
            return false;
        }
    }

    /// <summary>The app is about to crash. Write what is left.</summary>
    public static void WriteAll()
    {
        if (!Lock.Wait(LongPatience)) return;
        try
        {
            if (socket != null && Meet(LongPatience)) WriteFor(LongPatience);
        }
        catch (SocketException)
        {
            Disconnect();
        }
        finally
        {
            Lock.Release();
        }
    }

    /// <summary>
    /// The process ends. Write what is left, and close without cutting anything off. Unless `isLast`, there may be more
    /// calls, for which there is a new connection then.
    /// </summary>
    public static void Close(bool isLast)
    {
        isEnding = true;
        if (!isLast && Call.AreUnderWay)
        {
            WriteAll();
            return;
        }
        waitUntil = Now + LongPatience;
        if (!Lock.Wait(LongPatience)) return;
        try
        {
            // Another thread may have been here for the last time while this one waited.
            if (isOver) return;
            isOver = isLast;
            if (socket == null || !Meet(TimeLeft) || !WriteFor(TimeLeft)) return;
            var from = 0;
            SendAll(Encoding.ASCII.GetBytes("0\r\n\r\n"), ref from, TimeLeft);
            while (WaitFor(SelectMode.SelectRead, TimeLeft) && TimeLeft > 0) Read();
        }
        catch (SocketException)
        {
            // The collector has closed it.
        }
        finally
        {
            Disconnect();
            if (!isOver) retryAt = long.MinValue;
            Lock.Release();
        }
    }

    /// <summary>A call is over. When the process ends, there may not be another one.</summary>
    public static void Ended()
    {
        if (isEnding && !isOver) Close(isLast: false);
    }

    private static void Announce()
    {
        // For a person at a terminal only: a program that runs this one may read what it prints.
        if (Environment.GetEnvironmentVariable("NETBRIDGE_QUIET") == "1" || Console.IsErrorRedirected) return;
        var arrow = OperatingSystem.IsWindows() ? "->" : "\u2192";
        using var stderr = Console.OpenStandardError();
        stderr.Write(Encoding.UTF8.GetBytes($"[netbridge] capturing HTTP in pid {Environment.ProcessId} {arrow} http://localhost:{Port}\n"));
    }

    /// <summary>Tell the collector what the types in .proto files look like, unless it knows. Each has its name and what is in it.</summary>
    public static void SendFiles(IEnumerable<(string Name, Func<byte[]> Content)> files)
    {
        var unknown = new List<string>();
        lock (Files)
        {
            foreach (var (name, content) in files)
            {
                if (Files.Add(name)) unknown.Add(Convert.ToBase64String(content()));
            }
        }
        if (unknown.Count > 0) Send(new Message().Add("kind", "types").Add("files", unknown));
    }
}
