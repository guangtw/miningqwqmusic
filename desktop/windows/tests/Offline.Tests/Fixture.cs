using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using MiningQwQMusic.Offline;

// Every HTTP request terminates in this in-process handler, including redirects.
internal sealed class FixtureHandler : HttpMessageHandler
{
    internal const string Site = "echo.miningqwq.cn";
    internal const string Cdn = "m7.music.126.net";
    internal const string Cookie = "synthetic=local-only";
    internal byte[] Audio = Wave.Create(32_000);
    internal bool BlockNetwork;
    internal string Digest => Convert.ToHexString(MD5.HashData(Audio)).ToLowerInvariant();
    internal Action<JsonObject>? ChangeManifest;
    internal Func<HttpRequestMessage, HttpResponseMessage>? ServeMedia;
    internal readonly ConcurrentQueue<(Uri Uri, bool Cookie)> Requests = new();

    internal static string MediaUrl(string id) => $"https://{Cdn}/{id}.wav?fixture=private";

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var uri = request.RequestUri!;
        var cookie = request.Headers.TryGetValues("Cookie", out var cookies);
        Requests.Enqueue((uri, cookie));
        if (BlockNetwork) throw new InvalidOperationException("Cold worker HTTP disabled");
        if (uri.Host == Site)
        {
            if (!cookie || string.Join("", cookies!) != Cookie) throw new Exception("Missing synthetic session on fixed API");
            var id = uri.Segments[^2].TrimEnd('/');
            var digest = Digest;
            var data = JsonSerializer.SerializeToNode(new {
                trackId = id, sourceTrackId = id, url = MediaUrl(id), size = Audio.Length,
                level = "standard", contentLevel = "standard", format = "wav", expectedDurationMs = Wave.Duration(Audio.Length),
                contentMd5 = digest, access = "free", preview = false, resolvedVia = "primary",
                offline = new { url = MediaUrl(id), mime = "audio/wav", bytes = Audio.Length, md5 = digest,
                    durationMs = Wave.Duration(Audio.Length), level = "standard" }
            })!.AsObject();
            ChangeManifest?.Invoke(data);
            var json = new JsonObject { ["code"] = 0, ["data"] = data };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) {
                Content = new StringContent(json.ToJsonString(), Encoding.UTF8, "application/json")
            });
        }
        if (cookie || request.Headers.Authorization != null) throw new Exception("Credentials sent outside the site");
        if (uri.Host != Cdn) throw new Exception($"Unexpected network destination: {uri.Host}");
        var response = ServeMedia?.Invoke(request) ?? new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(Audio) };
        return Task.FromResult(response);
    }
}

internal static class Wave
{
    // Mono PCM16 at 16 kHz. Deterministic samples make a wrong offset visible in byte comparisons.
    internal static byte[] Create(int payloadLength)
    {
        var result = new byte[44 + payloadLength];
        "RIFF"u8.CopyTo(result);
        BinaryPrimitives.WriteInt32LittleEndian(result.AsSpan(4), result.Length - 8);
        "WAVEfmt "u8.CopyTo(result.AsSpan(8));
        BinaryPrimitives.WriteInt32LittleEndian(result.AsSpan(16), 16);
        BinaryPrimitives.WriteInt16LittleEndian(result.AsSpan(20), 1);
        BinaryPrimitives.WriteInt16LittleEndian(result.AsSpan(22), 1);
        BinaryPrimitives.WriteInt32LittleEndian(result.AsSpan(24), 16_000);
        BinaryPrimitives.WriteInt32LittleEndian(result.AsSpan(28), 32_000);
        BinaryPrimitives.WriteInt16LittleEndian(result.AsSpan(32), 2);
        BinaryPrimitives.WriteInt16LittleEndian(result.AsSpan(34), 16);
        "data"u8.CopyTo(result.AsSpan(36));
        BinaryPrimitives.WriteInt32LittleEndian(result.AsSpan(40), payloadLength);
        for (var i = 44; i < result.Length; i++) result[i] = (byte)(i % 251);
        return result;
    }

    internal static long Duration(long length) => (length - 44) * 1000 / 32_000;

    // Portable fixture substitute for Windows' duration probe. Read the persisted file.
    internal static async Task<long> ReadDuration(string path, CancellationToken token)
    {
        await using var stream = File.OpenRead(path);
        var header = new byte[44];
        await stream.ReadExactlyAsync(header, token);
        if (!header.AsSpan(0, 4).SequenceEqual("RIFF"u8) || !header.AsSpan(8, 8).SequenceEqual("WAVEfmt "u8) ||
            BinaryPrimitives.ReadInt32LittleEndian(header.AsSpan(40)) != stream.Length - 44) return 0;
        return Duration(stream.Length);
    }
}

// The first read transfers data. The second blocks until cancellation so progress can be
// inspected through the real list command while the file is still being written.
internal sealed class PausedAudio(byte[] data) : MemoryStream(data, writable: false)
{
    internal readonly TaskCompletionSource Paused = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal readonly TaskCompletionSource Canceled = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
    {
        if (Position == 0) return await base.ReadAsync(buffer[..Math.Min(buffer.Length, 8_000)], token);
        Paused.TrySetResult();
        try { await Task.Delay(Timeout.InfiniteTimeSpan, token); }
        catch (OperationCanceledException) { Canceled.TrySetResult(); throw; }
        return 0;
    }
}
