using System.Text.Json;
using System.Text.Json.Nodes;

namespace MiningQwQMusic.Offline;

internal sealed class OfflineProtocol(OfflineStore store, Func<OfflineRequest, CancellationToken, Task<OfflineAsset>> resolve, Func<string, string> issueUrl)
{
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal async Task<object?> ExecuteAsync(string command, JsonElement payload, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (payload.ValueKind != JsonValueKind.Object) throw Invalid();
        switch (command)
        {
            case "capabilities": return store.Capabilities();
            case "list": return store.List();
            case "set-cache":
                if (!payload.TryGetProperty("maxBytes", out var limit) || limit.ValueKind != JsonValueKind.Number || !limit.TryGetInt64(out var bytes)) throw Invalid();
                return store.SetCache(Bool(payload, "enabled"), bytes);
            case "clear-cache": store.ClearCache(); return null;
            case "invalidate": store.Invalidate(TrackId(payload, "trackId")); return null;
            case "remove": store.Remove(Text(payload, "id", 64)); return null;
            case "find":
                var row = store.Find(TrackId(payload, "trackId"), Quality(payload), Optional(payload, "id", 64),
                    Digest(payload, optional: true), Bool(payload, "anyQuality", false));
                if (row is null) return new JsonObject();
                var result = JsonSerializer.SerializeToNode(row, Json)!.AsObject();
                result["url"] = issueUrl(row.Id);
                return result;
            case "start":
                var request = ParseStart(payload);
                if (request.Kind == "cache" && !store.CanStartCache()) return new JsonObject();
                long? cacheRequest = request.Kind == "cache" ? store.BeginCache(request.TrackId) : null;
                var asset = await resolve(request, token);
                token.ThrowIfCancellationRequested();
                return (object?)store.Start(request, asset, cacheRequest) ?? new JsonObject();
            default: throw new InvalidOperationException("unsupported_client");
        }
    }

    private static OfflineRequest ParseStart(JsonElement payload)
    {
        // Only ordinary v1 assets are supported. A future processed-asset request needs its own contract.
        foreach (var key in payload.EnumerateObject())
            if (key.Name is not ("kind" or "quality" or "source" or "unmeteredOnly" or "track" or "unblockMode"))
                throw new InvalidOperationException("unsupported_source");
        var kind = Text(payload, "kind", 8);
        if (kind is not ("cache" or "download") || !payload.TryGetProperty("track", out var track) || track.ValueKind != JsonValueKind.Object) throw Invalid();
        string? md5 = null;
        if (payload.TryGetProperty("source", out var source))
        {
            if (source.ValueKind != JsonValueKind.Object) throw Invalid();
            foreach (var key in source.EnumerateObject())
                if (key.Name is not ("url" or "mime" or "bytes" or "md5" or "durationMs" or "level"))
                    throw new InvalidOperationException("unsupported_source");
            md5 = Digest(source, optional: false);
        }
        if (kind == "cache" && md5 is null) throw new InvalidOperationException("unsupported_source");
        var mode = Optional(payload, "unblockMode", 16) ?? "auto";
        if (mode is not ("auto" or "force_off" or "force_on")) throw Invalid();
        return new OfflineRequest(kind, TrackId(track, "id"), Text(track, "name", 256), Optional(track, "artist", 512) ?? "",
            Quality(payload), kind == "cache" || Bool(payload, "unmeteredOnly", true), md5, mode);
    }

    private static string TrackId(JsonElement obj, string name)
    {
        var id = Text(obj, name, 24);
        return id.All(char.IsAsciiDigit) ? id : throw Invalid();
    }

    private static string Quality(JsonElement obj)
    {
        var quality = Text(obj, "quality", 16);
        return OfflineFiles.Levels.Contains(quality) ? quality : throw Invalid();
    }

    private static string? Digest(JsonElement obj, bool optional)
    {
        var digest = Optional(obj, "md5", 32);
        if (optional && digest is null) return null;
        return digest is { Length: 32 } && digest.All(char.IsAsciiHexDigit) ? digest.ToLowerInvariant() : throw Invalid();
    }

    private static string Text(JsonElement obj, string key, int max)
        => Optional(obj, key, max) is { Length: > 0 } value ? value : throw Invalid();

    private static string? Optional(JsonElement obj, string key, int max)
    {
        if (!obj.TryGetProperty(key, out var value)) return null;
        return value.ValueKind == JsonValueKind.String && value.GetString() is { } text && text.Length <= max ? text : throw Invalid();
    }

    private static bool Bool(JsonElement obj, string key, bool? fallback = null)
    {
        if (!obj.TryGetProperty(key, out var value)) return fallback ?? throw Invalid();
        return value.ValueKind is JsonValueKind.True or JsonValueKind.False ? value.GetBoolean() : throw Invalid();
    }

    private static InvalidOperationException Invalid() => new("invalid_request");
}
