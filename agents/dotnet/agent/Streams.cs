namespace Netbridge;

internal delegate void Seen(ReadOnlySpan<byte> data);

internal static class SeenExtensions
{
    public static void Quietly(this Seen seen, ReadOnlySpan<byte> data)
    {
        try
        {
            seen(data);
        }
        catch (Exception error)
        {
            Quiet.Trouble(error);
        }
    }
}

/// <summary>A stream that tells what is written to it.</summary>
internal sealed class WatchedWrites : Stream
{
    private readonly Stream stream;
    private readonly Seen seen;

    public WatchedWrites(Stream stream, Seen seen)
    {
        this.stream = stream;
        this.seen = seen;
    }

    public override bool CanRead => stream.CanRead;
    public override bool CanSeek => stream.CanSeek;
    public override bool CanWrite => stream.CanWrite;
    public override long Length => stream.Length;
    public override long Position { get => stream.Position; set => stream.Position = value; }
    public override int Read(byte[] buffer, int offset, int count) => stream.Read(buffer, offset, count);
    public override long Seek(long offset, SeekOrigin origin) => stream.Seek(offset, origin);
    public override void SetLength(long value) => stream.SetLength(value);
    public override void Flush() => stream.Flush();
    public override Task FlushAsync(CancellationToken token) => stream.FlushAsync(token);

    // What was taken over is looked at first: the app may use its memory for something else once it is written.
    public override void Write(byte[] buffer, int offset, int count)
    {
        ValidateBufferArguments(buffer, offset, count);
        seen.Quietly(buffer.AsSpan(offset, count));
        stream.Write(buffer, offset, count);
    }

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        seen.Quietly(buffer);
        stream.Write(buffer);
    }

    public override void WriteByte(byte value)
    {
        seen.Quietly(new[] { value });
        stream.WriteByte(value);
    }

    public override IAsyncResult BeginWrite(byte[] buffer, int offset, int count, AsyncCallback? callback, object? state)
    {
        ValidateBufferArguments(buffer, offset, count);
        seen.Quietly(buffer.AsSpan(offset, count));
        return stream.BeginWrite(buffer, offset, count, callback, state);
    }

    public override void EndWrite(IAsyncResult result) => stream.EndWrite(result);

    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken token)
    {
        ValidateBufferArguments(buffer, offset, count);
        seen.Quietly(buffer.AsSpan(offset, count));
        return stream.WriteAsync(buffer, offset, count, token);
    }

    public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken token = default)
    {
        seen.Quietly(buffer.Span);
        return stream.WriteAsync(buffer, token);
    }

    protected override void Dispose(bool isDisposing)
    {
        if (isDisposing) stream.Dispose();
    }

    public override ValueTask DisposeAsync() => stream.DisposeAsync();
}

/// <summary>A stream that tells what the app reads from it.</summary>
internal sealed class WatchedReads : Stream
{
    private readonly Stream stream;
    private readonly Download body;
    private readonly Seen got;

    public WatchedReads(Stream stream, Download body)
    {
        this.stream = stream;
        this.body = body;
        got = body.Got;
    }

    public override bool CanRead => stream.CanRead;
    public override bool CanSeek => stream.CanSeek;
    public override bool CanWrite => stream.CanWrite;
    public override bool CanTimeout => stream.CanTimeout;
    public override int ReadTimeout { get => stream.ReadTimeout; set => stream.ReadTimeout = value; }
    public override int WriteTimeout { get => stream.WriteTimeout; set => stream.WriteTimeout = value; }
    public override long Length => stream.Length;
    public override long Position { get => stream.Position; set => stream.Position = value; }
    public override long Seek(long offset, SeekOrigin origin) => stream.Seek(offset, origin);
    public override void SetLength(long value) => stream.SetLength(value);
    public override void Flush() => stream.Flush();
    public override Task FlushAsync(CancellationToken token) => stream.FlushAsync(token);
    public override void Write(byte[] buffer, int offset, int count) => stream.Write(buffer, offset, count);

    private int Got(ReadOnlySpan<byte> buffer, int count)
    {
        if (count > 0) got.Quietly(buffer[..count]);
        else if (!buffer.IsEmpty) body.Complete();
        return count;
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        ValidateBufferArguments(buffer, offset, count);
        return Read(buffer.AsSpan(offset, count));
    }

    public override int Read(Span<byte> buffer)
    {
        int count;
        try
        {
            count = stream.Read(buffer);
        }
        catch (Exception error)
        {
            body.Failed(error);
            throw;
        }
        return Got(buffer, count);
    }

    public override int ReadByte()
    {
        Span<byte> one = stackalloc byte[1];
        return Read(one) == 0 ? -1 : one[0];
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token)
    {
        ValidateBufferArguments(buffer, offset, count);
        return ReadAsync(buffer.AsMemory(offset, count), token).AsTask();
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
    {
        int count;
        try
        {
            count = await stream.ReadAsync(buffer, token).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            body.Failed(error);
            throw;
        }
        return Got(buffer.Span, count);
    }

    // What Stream has for these two takes up a thread for as long as nothing comes in.
    public override IAsyncResult BeginRead(byte[] buffer, int offset, int count, AsyncCallback? callback, object? state)
    {
        // The app finds its state in the result, which the task of ReadAsync() has no place for.
        var source = new TaskCompletionSource<int>(state);
        var read = ReadAsync(buffer, offset, count, CancellationToken.None);
        read.ConfigureAwait(false).GetAwaiter().OnCompleted(() =>
        {
            if (read.IsFaulted) source.SetException(read.Exception!.InnerExceptions);
            else if (read.IsCanceled) source.SetCanceled();
            else source.SetResult(read.Result);
            callback?.Invoke(source.Task);
        });
        return source.Task;
    }

    public override int EndRead(IAsyncResult result) => ((Task<int>)result).GetAwaiter().GetResult();

    // Not left to what Stream has for this either: if the body ends too early, .NET words that in another way here.
    public override void CopyTo(Stream destination, int bufferSize)
    {
        ValidateCopyToArguments(destination, bufferSize);
        try
        {
            stream.CopyTo(new WatchedWrites(destination, got), bufferSize);
        }
        catch (Exception error)
        {
            body.Failed(error);
            throw;
        }
        body.Complete();
    }

    public override Task CopyToAsync(Stream destination, int bufferSize, CancellationToken token)
    {
        ValidateCopyToArguments(destination, bufferSize);
        return Copy();

        async Task Copy()
        {
            try
            {
                await stream.CopyToAsync(new WatchedWrites(destination, got), bufferSize, token).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                body.Failed(error);
                throw;
            }
            body.Complete();
        }
    }

    protected override void Dispose(bool isDisposing)
    {
        if (isDisposing) stream.Dispose();
        body.Dropped();
    }

    public override async ValueTask DisposeAsync()
    {
        await stream.DisposeAsync().ConfigureAwait(false);
        body.Dropped();
    }
}
