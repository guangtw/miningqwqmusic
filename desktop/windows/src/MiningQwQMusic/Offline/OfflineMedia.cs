using System.Net.Http.Headers;

namespace MiningQwQMusic.Offline;

internal sealed record OfflineResponse(int Status, string Mime, long Length, string? ContentRange, Stream? Body);

internal static class OfflineMedia
{
    // A GET body owns the verified file handle. All responses without a body close it here.
    internal static OfflineResponse Read(Stream source, string mime, string method, string? range)
    {
        bool transferred = false;
        try
        {
            if (method is not ("GET" or "HEAD"))
                return new(405, mime, 0, null, null);

            long size = source.Length;
            if (method == "HEAD")
                return new(200, mime, size, null, null);

            long start = 0;
            long length = size;
            string? contentRange = null;

            if (range is not null)
            {
                if (!TryRange(range, size, out start, out long end))
                    return new(416, mime, 0, FormattableString.Invariant($"bytes */{size}"), null);

                length = end - start + 1;
                contentRange = FormattableString.Invariant($"bytes {start}-{end}/{size}");
            }

            var body = new MediaSlice(source, start, length);
            var response = new OfflineResponse(contentRange is null ? 200 : 206, mime, length, contentRange, body);
            transferred = true;
            return response;
        }
        finally
        {
            if (!transferred) source.Dispose();
        }
    }

    private static bool TryRange(string header, long size, out long start, out long end)
    {
        start = 0;
        end = size - 1;
        if (size == 0 || header.Length > 128 || header.Contains(',') ||
            !RangeHeaderValue.TryParse(header, out var parsed) ||
            !parsed.Unit.Equals("bytes", StringComparison.OrdinalIgnoreCase) || parsed.Ranges.Count != 1)
            return false;

        var requested = parsed.Ranges.First();
        if (requested.From is long from)
        {
            start = from;
            end = Math.Min(requested.To ?? end, end);
            return start <= end;
        }

        if (requested.To is not long suffix || suffix == 0) return false;
        start = size - Math.Min(suffix, size);
        return true;
    }

    // Expose offsets relative to this response, including for WebView2's random-access stream adapter.
    private sealed class MediaSlice(Stream source, long start, long length) : Stream
    {
        private readonly object gate = new();
        private long position;
        private bool closed;

        public override bool CanRead => !closed;
        public override bool CanSeek => !closed;
        public override bool CanWrite => false;
        public override long Length { get { ThrowIfClosed(); return length; } }
        public override long Position
        {
            get { lock (gate) { ThrowIfClosed(); return position; } }
            set => Seek(value, SeekOrigin.Begin);
        }

        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

        public override int Read(Span<byte> buffer)
        {
            lock (gate)
            {
                ThrowIfClosed();
                int count = (int)Math.Min(buffer.Length, length - position);
                if (count == 0) return 0;
                source.Position = start + position;
                int read = source.Read(buffer[..count]);
                position += read;
                return read;
            }
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            lock (gate)
            {
                ThrowIfClosed();
                long basis = origin switch
                {
                    SeekOrigin.Begin => 0,
                    SeekOrigin.Current => position,
                    SeekOrigin.End => length,
                    _ => throw new ArgumentOutOfRangeException(nameof(origin))
                };
                if (offset < -basis || offset > length - basis)
                    throw new IOException("Seek outside media response.");
                return position = basis + offset;
            }
        }

        public override void Flush() => ThrowIfClosed();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                lock (gate)
                {
                    if (!closed)
                    {
                        closed = true;
                        source.Dispose();
                    }
                }
            }
            base.Dispose(disposing);
        }

        private void ThrowIfClosed() => ObjectDisposedException.ThrowIf(closed, this);
    }
}
