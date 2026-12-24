using System.Globalization;
using System.Net;
using System.Net.Http;

namespace Netbridge;

/// <summary>The body of a response, as far as the app reads it.</summary>
internal sealed class Download
{
    /// <summary>With this, whoever has only the stream keeps the content too, whose end would be taken for that of the body.</summary>
    private readonly HttpResponseMessage response;
    private readonly Call call;
    private readonly GrpcCall? grpc;
    /// <summary>Bytes that there still are, if the server said how many.</summary>
    private long? left;
    private bool hasBegun;

    public Download(HttpResponseMessage response, Call call, GrpcCall? grpc)
    {
        this.response = response;
        this.call = call;
        this.grpc = grpc;
        if (response.Content.Headers.NonValidated.TryGetValues("Content-Length", out var values) && long.TryParse(values.ToString(), NumberStyles.None, CultureInfo.InvariantCulture, out var length)) left = length;
    }

    public bool IsEmpty => left == 0 || response.StatusCode is HttpStatusCode.NoContent or HttpStatusCode.NotModified;

    public void Got(ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty) return;
        hasBegun = true;
        if (grpc != null) grpc.Received(data);
        else call.ResponseBody(data);
        // Who knows the length needn't read on to find the end.
        if (left != null && (left -= data.Length) <= 0) Complete();
    }

    public void Complete() => Quiet.Run(() =>
    {
        if (grpc != null) grpc.Completed(response);
        else call.End(trailers: new Headers().Add(response.TrailingHeaders));
    });

    public void Failed(Exception error) => Quiet.Run(() =>
    {
        if (grpc != null) grpc.Failed(error);
        else call.Fail(Errors.Describe(error));
    });

    /// <summary>The app has no more use for it.</summary>
    public void Dropped() => Quiet.Run(() =>
    {
        if (grpc != null) grpc.Dropped();
        else call.End(isCancelled: hasBegun);
    });
}

/// <summary>What the app gets in place of the content of a response.</summary>
internal sealed class Watched : HttpContent
{
    private readonly HttpContent content;
    private readonly Download body;

    public Watched(HttpContent content, Download body)
    {
        this.content = content;
        this.body = body;
        foreach (var (name, values) in content.Headers.NonValidated)
        {
            foreach (var value in values) Headers.TryAddWithoutValidation(name, value);
        }
    }

    protected override bool TryComputeLength(out long length)
    {
        length = 0;
        return false;
    }

    protected override Stream CreateContentReadStream(CancellationToken token) => new WatchedReads(content.ReadAsStream(token), body);
    protected override Task<Stream> CreateContentReadStreamAsync() => CreateContentReadStreamAsync(default);
    protected override async Task<Stream> CreateContentReadStreamAsync(CancellationToken token) => new WatchedReads(await content.ReadAsStreamAsync(token).ConfigureAwait(false), body);

    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) => SerializeToStreamAsync(stream, context, default);

    protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken token)
    {
        try
        {
            await content.CopyToAsync(new WatchedWrites(stream, body.Got), context, token).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            body.Failed(error);
            throw;
        }
        body.Complete();
    }

    protected override void SerializeToStream(Stream stream, TransportContext? context, CancellationToken token)
    {
        try
        {
            content.CopyTo(new WatchedWrites(stream, body.Got), context, token);
        }
        catch (Exception error)
        {
            body.Failed(error);
            throw;
        }
        body.Complete();
    }

    protected override void Dispose(bool isDisposing)
    {
        if (isDisposing)
        {
            GC.SuppressFinalize(this);
            content.Dispose();
        }
        body.Dropped();
        base.Dispose(isDisposing);
    }

    /// <summary>The app has let go of it without a word.</summary>
    ~Watched() => Dispose(false);
}
