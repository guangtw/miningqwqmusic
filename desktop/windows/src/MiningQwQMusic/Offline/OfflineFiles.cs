using System.Security.Cryptography;
using System.Text.Json;

namespace MiningQwQMusic.Offline;

internal sealed record OfflineRequest(string Kind, string TrackId, string Name, string Artist,
    string Quality, bool UnmeteredOnly, string? ExpectedMd5 = null, string UnblockMode = "auto");

// Open is supplied by the native resolver. Neither its URL nor its credentials are persisted.
internal sealed record OfflineAsset(string Level, string Mime, long Bytes, string Md5, long DurationMs,
    Func<CancellationToken, Task<Stream>> Open);

internal sealed record OfflineEntry(string Id, string Kind, string TrackId, string Name, string Artist,
    long DurationMs, string Quality, string Level, string Mime, long Bytes, long WrittenBytes,
    string Status, string? Error, long CreatedAt, long LastUsedAt);
internal sealed record OfflineCapabilities(int Version, bool CacheEnabled, long MaxCacheBytes, bool ProcessedAssetDownload = false);
internal sealed record OfflineLibrary(int Version, bool CacheEnabled, long MaxCacheBytes, OfflineEntry[] Entries, bool ProcessedAssetDownload = false);

internal sealed record StoredAudio(OfflineEntry Entry, string Md5, long VerifiedAt);
internal sealed record OfflineIndex(int Version, bool CacheEnabled, long MaxCacheBytes,
    Dictionary<string, StoredAudio> Rows);

internal sealed class OfflineFiles
{
    internal const long MiB = 1024L * 1024;
    internal const long MaxFile = 256 * MiB;
    internal static readonly HashSet<string> Levels = new(StringComparer.Ordinal)
        { "standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "sky", "dolby", "jymaster" };
    private static readonly Dictionary<string, string> Extensions = new(StringComparer.Ordinal)
    {
        ["audio/mpeg"] = "mp3", ["audio/flac"] = "flac", ["audio/mp4"] = "m4a",
        ["audio/aac"] = "aac", ["audio/ogg"] = "ogg", ["audio/wav"] = "wav"
    };

    private readonly string directory;
    private string IndexPath => Path.Combine(directory, "index-v1.json");

    internal OfflineFiles(string directory)
    {
        this.directory = Path.GetFullPath(directory);
        Directory.CreateDirectory(this.directory);
    }

    // The desktop single-instance mutex is scoped to a logon session; LocalAppData is shared
    // between sessions of the same user. Keep a single index writer across those sessions too.
    internal FileStream Claim() => new(Path.Combine(directory, "library.lock"), FileMode.OpenOrCreate,
        FileAccess.ReadWrite, FileShare.None);

    internal static bool ValidId(string? id) => Guid.TryParseExact(id, "D", out var guid) && guid.ToString("D") == id;
    internal static bool ValidTrack(string? id) => id is { Length: > 0 and <= 24 } && id.All(char.IsAsciiDigit);
    internal static bool ValidMd5(string? value) => value is { Length: 32 } && value.All(char.IsAsciiHexDigit);

    internal static void CheckSource(OfflineRequest request, OfflineAsset asset)
    {
        if (request.Kind is not ("cache" or "download") || !ValidTrack(request.TrackId) ||
            !Levels.Contains(request.Quality)) throw new InvalidOperationException("invalid_request");
        if (!Levels.Contains(asset.Level) || !Extensions.ContainsKey(asset.Mime) ||
            asset.Bytes is <= 0 or > MaxFile || asset.DurationMs <= 0 || !ValidMd5(asset.Md5) ||
            (request.ExpectedMd5 != null && !string.Equals(request.ExpectedMd5, asset.Md5, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("unsupported_source");
    }

    // Only generated ids and MIME table extensions reach the filesystem.
    internal string Media(string id) => Path.Combine(directory, id + ".media");
    internal string Part(OfflineEntry entry) => Path.Combine(directory, entry.Id + ".part." + Extensions[entry.Mime]);

    internal OfflineIndex ReadIndex()
    {
        if (!File.Exists(IndexPath)) return new(1, false, 512 * MiB, new());
        using var stream = File.OpenRead(IndexPath);
        var index = JsonSerializer.Deserialize<OfflineIndex>(stream);
        if (index == null || index.Version != 1 || index.Rows == null ||
            index.MaxCacheBytes is < 64 * MiB or > 1024 * MiB ||
            index.Rows.Any(pair => !ValidId(pair.Key) || pair.Value?.Entry is not { } e || e.Id != pair.Key ||
                e.Status is not ("queued" or "transferring" or "failed" or "ready") ||
                e.Kind is not ("cache" or "download") || !ValidTrack(e.TrackId) ||
                !Extensions.ContainsKey(e.Mime) || !ValidMd5(pair.Value.Md5) || e.Bytes is <= 0 or > MaxFile))
            throw new InvalidDataException("storage_unavailable");
        return index;
    }

    internal void Save(OfflineIndex index)
    {
        var temporary = IndexPath + ".tmp";
        using (var output = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(output, index);
            output.Flush(flushToDisk: true);
        }
        File.Move(temporary, IndexPath, overwrite: true);
    }

    internal void CleanOrphans(OfflineIndex index)
    {
        foreach (string path in Directory.EnumerateFiles(directory))
        {
            string file = Path.GetFileName(path);
            int split = file.IndexOf('.');
            if (split < 1 || !ValidId(file[..split])) continue;
            string suffix = file[split..];
            if (suffix.StartsWith(".part.", StringComparison.Ordinal) ||
                (suffix == ".media" && (!index.Rows.TryGetValue(file[..split], out var row) || row.Entry.Status != "ready")))
                TryDelete(path);
        }
    }

    internal static void TryDelete(string path)
    {
        // Readers opened with delete sharing can finish even after the row is removed.
        // If the filesystem is temporarily unavailable, startup sweeps the orphan.
        try { File.Delete(path); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    internal bool SpaceAvailable(long bytes)
    {
        var drive = new DriveInfo(Path.GetPathRoot(directory)!);
        return drive.AvailableFreeSpace >= Math.Max(16 * MiB, bytes) + 8 * MiB;
    }

    internal bool HasExpectedLength(OfflineEntry entry)
    {
        var file = new FileInfo(Media(entry.Id));
        return file.Exists && file.Length == entry.Bytes;
    }

    internal static async Task VerifyAsync(string path, StoredAudio row,
        Func<string, CancellationToken, Task<long>> durationProbe, CancellationToken token)
    {
        // Hash a fresh read of the staged bytes, after flushing and closing the writer.
        using var stream = File.OpenRead(path);
        if (stream.Length != row.Entry.Bytes || !string.Equals(Convert.ToHexString(await MD5.HashDataAsync(stream, token)),
                row.Md5, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("integrity_failed");
        token.ThrowIfCancellationRequested();
        long duration;
        try { duration = await durationProbe(path, token); }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidDataException("integrity_failed", ex);
        }
        long expected = row.Entry.DurationMs;
        long tolerance = Math.Clamp(expected / 30, 4000, 10000);
        if (duration <= 0 || Math.Abs(duration - expected) > tolerance)
            throw new InvalidDataException("integrity_failed");
    }

    internal Stream? OpenVerified(StoredAudio row)
    {
        FileStream stream;
        try
        {
            stream = new FileStream(Media(row.Entry.Id), FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        }
        catch (FileNotFoundException) { return null; }
        try
        {
            if (stream.Length == row.Entry.Bytes && string.Equals(Convert.ToHexString(MD5.HashData(stream)),
                    row.Md5, StringComparison.OrdinalIgnoreCase))
            {
                stream.Position = 0;
                return stream;
            }
            throw new InvalidDataException("integrity_failed");
        }
        catch { stream.Dispose(); throw; }
    }
}
