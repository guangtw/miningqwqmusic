using System.Net;
using System.Text.Json;
using MiningQwQMusic.Services;

namespace MiningQwQMusic.Offline;

internal sealed class OfflineSource : IDisposable
{
    private readonly Func<Uri, CancellationToken, Task<string>> cookieHeader;
    private readonly HttpClient client;
    private readonly TimeProvider clock;
    private sealed record Identity(string Level, string Mime, long Bytes, string Md5, long DurationMs);
    private sealed record Grant(Uri Cdn, Identity File, TimeSpan RevalidateAfter);

    internal OfflineSource(Func<Uri, CancellationToken, Task<string>> cookieHeader, HttpMessageHandler? handler = null, TimeProvider? clock = null)
    {
        this.cookieHeader = cookieHeader;
        this.clock = clock ?? TimeProvider.System;
        client = new HttpClient(handler ?? new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            ConnectTimeout = TimeSpan.FromSeconds(15),
            PooledConnectionLifetime = TimeSpan.FromMinutes(3)
        })
        {
            MaxResponseContentBufferSize = 128 * 1024,
            Timeout = TimeSpan.FromSeconds(45)
        };
    }

    internal async Task<OfflineAsset> ResolveAsync(OfflineRequest request, CancellationToken token)
    {
        var issuedAt = clock.GetTimestamp();
        var grant = await GetGrantAsync(request, token).ConfigureAwait(false);
        var file = grant.File;
        return new OfflineAsset(file.Level, file.Mime, file.Bytes, file.Md5, file.DurationMs, async transferToken =>
        {
            // Metered queues and reconnects may outlive signed CDN URLs. Look up a fresh
            // grant with the current account while retaining the queued file's identity.
            var current = grant;
            if (clock.GetElapsedTime(issuedAt) >= grant.RevalidateAfter)
            {
                current = await GetGrantAsync(request, transferToken).ConfigureAwait(false);
                if (current.File != file) throw Unsupported();
            }
            return await OpenMediaAsync(current.Cdn, file.Bytes, transferToken).ConfigureAwait(false);
        });
    }

    private async Task<Grant> GetGrantAsync(OfflineRequest request, CancellationToken token)
    {
        var cache = request.Kind == "cache";
        if (request.Kind is not ("cache" or "download") ||
            !OfflineFiles.ValidTrack(request.TrackId) ||
            !OfflineFiles.Levels.Contains(request.Quality) || request.UnblockMode is not ("auto" or "force_on" or "force_off") ||
            cache && !OfflineFiles.ValidMd5(request.ExpectedMd5))
            throw Unsupported();

        // Only the server can issue a v1 offline grant for this track and quality.
        var action = cache ? "play-url" : "download-url";
        var path = $"api/music/track/{request.TrackId}/{action}?level={request.Quality}&offline=windows";
        if (cache) path += $"&unblockMode={request.UnblockMode}";
        var endpoint = new Uri(NavigationPolicy.Home, path);
        using var message = new HttpRequestMessage(HttpMethod.Get, endpoint);
        var cookies = await cookieHeader(endpoint, token).ConfigureAwait(false);
        if (!string.IsNullOrEmpty(cookies)) message.Headers.Add("Cookie", cookies);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseContentRead, token).ConfigureAwait(false);
        if (response.StatusCode != HttpStatusCode.OK)
        {
            if ((int)response.StatusCode >= 500) throw new IOException("transfer_failed");
            throw Unsupported();
        }

        try
        {
            using var body = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(token).ConfigureAwait(false));
            return ReadGrant(body.RootElement, request);
        }
        catch (JsonException) { throw Unsupported(); }
    }

    private static Grant ReadGrant(JsonElement root, OfflineRequest request)
    {
        if (Number(root, "code") != 0 || !root.TryGetProperty("data", out var data) ||
            Text(data, "trackId") != request.TrackId || !data.TryGetProperty("offline", out var grant) ||
            grant.ValueKind != JsonValueKind.Object)
            throw Unsupported();

        var cache = request.Kind == "cache";
        if (data.TryGetProperty("preview", out var preview) && preview.ValueKind != JsonValueKind.False ||
            data.TryGetProperty("access", out _) && Text(data, "access") != "free" ||
            data.TryGetProperty("restrictionReason", out var reason) && reason.ValueKind != JsonValueKind.Null &&
            !(reason.ValueKind == JsonValueKind.String && reason.GetString() == ""))
            throw Unsupported();
        if (cache && (preview.ValueKind != JsonValueKind.False || Text(data, "access") != "free" ||
            Text(data, "resolvedVia") is not ("primary" or "unblock")))
            throw Unsupported();

        string? level = Text(grant, "level"), mime = Text(grant, "mime"), md5 = Text(grant, "md5");
        long bytes = Number(grant, "bytes"), duration = Number(grant, "durationMs");
        if (level == null || !OfflineFiles.Levels.Contains(level) || !OfflineFiles.ValidMd5(md5) || bytes is <= 0 or > OfflineFiles.MaxFile ||
            duration is <= 0 or > 9_007_199_254_740_991 ||
            mime is not ("audio/mpeg" or "audio/mp4" or "audio/flac" or "audio/aac" or "audio/ogg" or "audio/wav") ||
            cache && !string.Equals(md5, request.ExpectedMd5, StringComparison.OrdinalIgnoreCase))
            throw Unsupported();

        // The shared API verifies upstream metadata before issuing data.offline. Older
        // v1 responses also repeat these fields on data; reject contradictory values.
        if (data.TryGetProperty("sourceTrackId", out _) && Text(data, "sourceTrackId") != request.TrackId ||
            data.TryGetProperty("format", out _) && MimeForFormat(Text(data, "format")) != mime ||
            data.TryGetProperty("size", out _) && Number(data, "size") != bytes ||
            data.TryGetProperty("expectedDurationMs", out _) && Number(data, "expectedDurationMs") != duration ||
            data.TryGetProperty("contentLevel", out _) && Text(data, "contentLevel") != level ||
            data.TryGetProperty("contentMd5", out _) && !string.Equals(Text(data, "contentMd5"), md5, StringComparison.OrdinalIgnoreCase))
            throw Unsupported();

        var cdn = ParseCdn(Text(grant, "url"));
        // The server upgrades an official upstream http URL to https in its offline grant.
        var raw = Text(data, "url");
        if (raw?.StartsWith("http://", StringComparison.OrdinalIgnoreCase) == true) raw = "https://" + raw[7..];
        if (!string.Equals(cdn.AbsoluteUri, ParseCdn(raw).AbsoluteUri, StringComparison.Ordinal))
            throw Unsupported();
        long ttl = Number(data, "ttlSeconds");
        long revalidateSeconds = ttl > 0 ? Math.Clamp(ttl / 2, 1, 60) : 60;
        return new Grant(cdn, new Identity(level, mime, bytes, md5!.ToLowerInvariant(), duration),
            TimeSpan.FromSeconds(revalidateSeconds));
    }

    private static string? Text(JsonElement obj, string key) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var item) &&
        item.ValueKind == JsonValueKind.String ? item.GetString() : null;

    private static long Number(JsonElement obj, string key) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var item) &&
        item.ValueKind == JsonValueKind.Number && item.TryGetInt64(out var number) ? number : -1;

    private static string? MimeForFormat(string? format) => format?.ToLowerInvariant() switch
    {
        "mp3" => "audio/mpeg", "m4a" or "mp4" => "audio/mp4", "flac" => "audio/flac",
        "aac" => "audio/aac", "ogg" => "audio/ogg", "wav" => "audio/wav", _ => null
    };

    private static Uri ParseCdn(string? address)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            !uri.IsDefaultPort || uri.UserInfo.Length != 0 || uri.Fragment.Length != 0 ||
            uri.HostNameType != UriHostNameType.Dns || !uri.IdnHost.EndsWith(".music.126.net", StringComparison.OrdinalIgnoreCase))
            throw Unsupported();
        return uri;
    }

    private async Task<Stream> OpenMediaAsync(Uri cdn, long bytes, CancellationToken token)
    {
        for (var hop = 0; hop <= 3; hop++)
        {
            // Fresh request, including after every redirect. The application cookie is only
            // ever attached to the fixed same-origin metadata endpoint above.
            using var request = new HttpRequestMessage(HttpMethod.Get, cdn);
            var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false);
            var handedOff = false;
            try
            {
                if ((int)response.StatusCode is 301 or 302 or 303 or 307 or 308)
                {
                    if (response.Headers.Location is not { } next || !Uri.TryCreate(cdn, next, out var target))
                        throw Unsupported();
                    cdn = ParseCdn(target.AbsoluteUri);
                    continue;
                }

                if (response.StatusCode != HttpStatusCode.OK) throw new IOException("transfer_failed");
                if (response.Content.Headers.ContentLength is long declared && declared != bytes ||
                    response.Content.Headers.ContentRange != null ||
                    response.Content.Headers.ContentEncoding.Any(x => !string.Equals(x, "identity", StringComparison.OrdinalIgnoreCase)))
                    throw new InvalidDataException("integrity_failed");
                var stream = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
                handedOff = true;
                return new ResponseStream(response, stream);
            }
            finally
            {
                if (!handedOff) response.Dispose();
            }
        }
        throw Unsupported();
    }

    private static InvalidDataException Unsupported() => new("unsupported_source");
    public void Dispose() => client.Dispose();

    private sealed class ResponseStream(HttpResponseMessage response, Stream body) : Stream
    {
        public override bool CanRead => body.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override int Read(byte[] buffer, int offset, int count) => body.Read(buffer, offset, count);
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token) =>
            ReadAsync(buffer.AsMemory(offset, count), token).AsTask();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(45));
            return await body.ReadAsync(buffer, timeout.Token).ConfigureAwait(false);
        }
        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing)
        {
            if (disposing) response.Dispose();
            base.Dispose(disposing);
        }
    }
}
