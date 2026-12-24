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
    private readonly int delay;
    private readonly Exception? failure;

    public Upload(HttpContent? content, Seen sent, int delay, Exception? failure)
    {
        this.content = content;
        this.sent = sent;
        this.delay = delay;
        this.failure = failure;
    }

    public async Task SendAsync(Stream stream, TransportContext? context, CancellationToken token)
    {
        if (content != null) await content.CopyToAsync(new WatchedWrites(stream, sent), context, token).ConfigureAwait(false);
        if (delay == 0) return;
        if (failure == null) await stream.FlushAsync(token).ConfigureAwait(false);
        await Task.Delay(delay, token).ConfigureAwait(false);
        if (failure != null) throw failure;
    }

    public void Send(Stream stream, TransportContext? context, CancellationToken token)
    {
        content?.CopyTo(new WatchedWrites(stream, sent), context, token);
        if (delay == 0) return;
        if (failure == null) stream.Flush();
        token.WaitHandle.WaitOne(delay);
        token.ThrowIfCancellationRequested();
        if (failure != null) throw failure;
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
