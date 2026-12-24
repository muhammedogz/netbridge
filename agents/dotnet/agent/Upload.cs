using System.Net;
using System.Net.Http;

namespace Netbridge;

/// <summary>
/// The body of a request, which tells of itself while it is sent. It also holds back the answer for a mock rule: only
/// here does a client wait for us, and stops if the app doesn't want to wait any longer. A request without a body has
/// an empty one for that, which leaves no trace in what is sent.
/// </summary>
internal sealed class Upload
{
    private readonly HttpContent? content;
    private readonly Seen sent;
    private readonly Exception? failure;
    /// <summary>Milliseconds. Only the first time that it is sent.</summary>
    private int delay;
    /// <summary>Bytes that were told of. If the server wants to have a password, the client sends it all once more.</summary>
    private long told;

    public Upload(HttpContent? content, Seen sent, int delay, Exception? failure)
    {
        this.content = content;
        this.sent = sent;
        this.delay = delay;
        this.failure = failure;
    }

    private WatchedWrites Watched(Stream stream)
    {
        var at = 0L;
        return new WatchedWrites(stream, data =>
        {
            var known = Math.Min(Math.Max(told - at, 0), data.Length);
            at += data.Length;
            told = Math.Max(told, at);
            sent(data[(int)known..]);
        });
    }

    public async Task SendAsync(Stream stream, TransportContext? context, CancellationToken token)
    {
        if (failure != null)
        {
            // Without a connection nobody would have read the body, and the app may want to send it to another server.
            if (delay > 0) await Task.Delay(delay, token).ConfigureAwait(false);
            throw failure;
        }
        if (content != null) await content.CopyToAsync(Watched(stream), context, token).ConfigureAwait(false);
        if (delay == 0) return;
        await stream.FlushAsync(token).ConfigureAwait(false);
        await Task.Delay(delay, token).ConfigureAwait(false);
        delay = 0;
    }

    public void Send(Stream stream, TransportContext? context, CancellationToken token)
    {
        if (failure != null)
        {
            Wait(token);
            throw failure;
        }
        content?.CopyTo(Watched(stream), context, token);
        if (delay == 0) return;
        stream.Flush();
        Wait(token);
        delay = 0;
    }

    private void Wait(CancellationToken token)
    {
        token.WaitHandle.WaitOne(delay);
        token.ThrowIfCancellationRequested();
    }

    /// <summary>The content that stands in for the app's has the headers of that. They tell the length too.</summary>
    public void CopyHeaders(HttpContent to)
    {
        if (content == null) return;
        foreach (var (name, values) in content.Headers.NonValidated)
        {
            foreach (var value in values) to.Headers.TryAddWithoutValidation(name, value);
        }
    }

    public void Dispose() => content?.Dispose();
}

/// <summary>A body that is sent while the answer may already come in.</summary>
internal sealed class Streamed : HttpContent
{
    private readonly Upload body;

    public Streamed(Upload body)
    {
        this.body = body;
        body.CopyHeaders(this);
    }

    protected override bool TryComputeLength(out long length)
    {
        length = 0;
        return false;
    }

    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) => body.SendAsync(stream, context, default);
    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken token) => body.SendAsync(stream, context, token);
    protected override void SerializeToStream(Stream stream, TransportContext? context, CancellationToken token) => body.Send(stream, context, token);

    protected override void Dispose(bool isDisposing)
    {
        if (isDisposing) body.Dispose();
        base.Dispose(isDisposing);
    }
}

/// <summary>A body that has to be out before the client looks at the answer. HttpClient knows that of the kinds derived from this one.</summary>
internal sealed class Whole : ByteArrayContent
{
    private readonly Upload body;

    public Whole(Upload body) : base(Array.Empty<byte>())
    {
        this.body = body;
        body.CopyHeaders(this);
    }

    protected override bool TryComputeLength(out long length)
    {
        length = 0;
        return false;
    }

    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) => body.SendAsync(stream, context, default);
    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken token) => body.SendAsync(stream, context, token);
    protected override void SerializeToStream(Stream stream, TransportContext? context, CancellationToken token) => body.Send(stream, context, token);

    protected override void Dispose(bool isDisposing)
    {
        if (isDisposing) body.Dispose();
        base.Dispose(isDisposing);
    }
}
