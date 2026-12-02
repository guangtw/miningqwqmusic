using System.Diagnostics;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using MiningQwQMusic.Offline;

internal static class Program
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private static async Task Main(string[] args)
    {
        if (args.Length == 2)
        {
            if (args[0] is "browser-online" or "browser-offline") await BrowserTransport(args[0], args[1]);
            else await ColdWorker(args[0], args[1]);
            return;
        }
        await ColdProcesses();
        await PlaybackAndRestart();
        await QueueAndVerification();
        await TransferLifecycle();
        await CacheBudget();
        await CacheSingleSlot();
        await SourceBoundaries();
    }

    private static void Check(bool condition, string explanation)
    {
        if (!condition) throw new Exception(explanation);
    }

    private static async Task CacheSingleSlot()
    {
        using var s = new Session();
        await s.Command("set-cache", new { enabled = true, maxBytes = 64L * 1024 * 1024 });
        var download = String(await s.Start("download", "141"), "id");
        await s.AwaitStatus(download, "ready");
        var first = String(await s.Start("cache", "141"), "id");
        await s.AwaitStatus(first, "ready");
        using var playing = s.Store.OpenRead(first, out _)!;
        var second = String(await s.Start("cache", "141", "exhigh"), "id");
        await s.AwaitStatus(second, "ready");
        Check(playing.ReadByte() >= 0, "Open playback handle must remain readable");
        s.Restart();
        var rows = (await s.Command("list")).GetProperty("entries").EnumerateArray().Select(row => String(row, "id")).ToHashSet();
        Check(rows.SetEquals(new[] { download, second }), "Cache slot or manual download did not survive correctly");

        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        s.Protocol = new OfflineProtocol(s.Store, async (request, ct) => {
            if (request.Quality == "lossless") { entered.SetResult(); await release.Task; }
            return await s.Source.ResolveAsync(request, ct);
        }, _ => "unused");
        var old = s.Start("cache", "142");
        await entered.Task;
        var newer = String(await s.Start("cache", "142", "exhigh"), "id");
        await s.AwaitStatus(newer, "ready");
        release.SetResult();
        await Reject(async () => await old, "Superseded authorization must not start");
        Check(s.Store.List().Entries.Count(row => row.TrackId == "142" && row.Kind == "cache") == 1, "Late authorization published");

        s.Store.Dispose();
        var indexPath = Path.Combine(s.DirectoryPath, "index-v1.json");
        var index = JsonNode.Parse(File.ReadAllText(indexPath))!.AsObject();
        var indexRows = index["Rows"]!.AsObject();
        var legacy = indexRows[second]!.DeepClone();
        var duplicate = Guid.NewGuid().ToString("D");
        legacy["Entry"]!["Id"] = duplicate;
        legacy["Entry"]!["Quality"] = "hires";
        legacy["Entry"]!["CreatedAt"] = legacy["Entry"]!["CreatedAt"]!.GetValue<long>() + 1;
        indexRows[duplicate] = legacy;
        File.Copy(Path.Combine(s.DirectoryPath, second + ".media"), Path.Combine(s.DirectoryPath, duplicate + ".media"));
        File.WriteAllText(indexPath, index.ToJsonString());
        s.Restart();
        rows = s.Store.List().Entries.Select(row => row.Id).ToHashSet();
        Check(rows.Contains(duplicate) && !rows.Contains(second) && rows.Contains(download), "Legacy cache merge or download preservation failed");
        Check(!File.Exists(Path.Combine(s.DirectoryPath, second + ".media")), "Legacy cache file was not cleaned");
    }

    private static string String(JsonElement row, string key) => row.GetProperty(key).GetString()!;
    private static async Task Reject(Func<Task> action, string explanation)
    {
        try { await action(); }
        catch (Exception e) when (e is InvalidOperationException or InvalidDataException or HttpRequestException or ArgumentException) { return; }
        throw new Exception("Expected refusal: " + explanation);
    }

    private sealed class Session : IDisposable
    {
        public readonly string DirectoryPath;
        private readonly bool ownsDirectory;
        public readonly FixtureHandler Handler = new();
        public readonly OfflineSource Source;
        public OfflineStore Store;
        public OfflineProtocol Protocol;
        public volatile bool NetworkAllowed = true;
        private readonly Dictionary<string, string> tickets = new();
        public int Resolutions;

        public Session(string? directory = null)
        {
            ownsDirectory = directory == null;
            DirectoryPath = directory ?? Directory.CreateTempSubdirectory("mining-win-offline-").FullName;
            Source = new OfflineSource((uri, token) => {
                Check(uri.Scheme == "https" && uri.Host == FixtureHandler.Site &&
                      uri.AbsolutePath.StartsWith("/api/music/track/", StringComparison.Ordinal), "Cookie scope escaped API");
                return Task.FromResult(FixtureHandler.Cookie);
            }, Handler);
            Store = OpenStore();
            Protocol = OpenProtocol();
        }

        private OfflineStore OpenStore() => new(DirectoryPath, Wave.ReadDuration, _ => NetworkAllowed);
        private OfflineProtocol OpenProtocol() => new(Store, (request, ct) => {
            Interlocked.Increment(ref Resolutions);
            return Source.ResolveAsync(request, ct);
        }, id => {
            var url = "https://echo.miningqwq.cn/__mining_offline__/media/" + Guid.NewGuid().ToString("N");
            tickets.Add(url, id);
            return url;
        });

        public void Restart()
        {
            Store.Dispose();
            tickets.Clear();
            Store = OpenStore();
            Protocol = OpenProtocol();
        }

        public async Task<JsonElement> Command(string name, object? payload = null)
        {
            var result = await Protocol.ExecuteAsync(name, JsonSerializer.SerializeToElement(payload ?? new { }, Json), default);
            return JsonSerializer.SerializeToElement(result, Json);
        }

        public Task<JsonElement> Start(string kind, string trackId, string quality = "lossless")
        {
            var track = new { id = trackId, name = "合成 WAV", artist = "测试" };
            if (kind == "download") return Command("start", new { kind, track, quality, unmeteredOnly = true });
            var source = new { md5 = Handler.Digest, level = "standard", bytes = Handler.Audio.Length,
                mime = "audio/wav", durationMs = Wave.Duration(Handler.Audio.Length), url = FixtureHandler.MediaUrl(trackId) };
            return Command("start", new { kind, track, quality, unmeteredOnly = true, source });
        }

        public async Task<JsonElement> AwaitStatus(string id, string status)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            while (true)
            {
                var entries = (await Command("list")).GetProperty("entries");
                var row = entries.EnumerateArray().FirstOrDefault(x => String(x, "id") == id);
                if (row.ValueKind == JsonValueKind.Object)
                {
                    if (String(row, "status") == status) return row;
                    if (String(row, "status") == "failed" && status != "failed")
                        throw new Exception("Unexpected failure " + row);
                }
                await Task.Delay(20, timeout.Token);
            }
        }

        public Stream OpenMedia(string ticket, out string mime)
        {
            Check(tickets.TryGetValue(ticket, out var id), "Unknown fixture document ticket");
            var stream = Store.OpenRead(id!, out mime);
            return stream ?? throw new Exception("Failed opening verified file");
        }

        public void Dispose()
        {
            Store.Dispose();
            Source.Dispose();
            if (ownsDirectory) Directory.Delete(DirectoryPath, recursive: true);
        }
    }

    // Two invocations guarantee that playback cannot depend on an object, grant or
    // open file handle left behind by the process which downloaded the fixture.
    private static async Task ColdProcesses()
    {
        var dir = Directory.CreateTempSubdirectory("mining-win-cold-");
        try
        {
            foreach (string phase in new[] { "save-fixture", "offline-play" })
            {
                var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false };
                if (string.Equals(Path.GetFileNameWithoutExtension(start.FileName), "dotnet", StringComparison.OrdinalIgnoreCase))
                    start.ArgumentList.Add(typeof(Program).Assembly.Location);
                start.ArgumentList.Add(phase);
                start.ArgumentList.Add(dir.FullName);
                using var process = Process.Start(start)!;
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(40));
                try { await process.WaitForExitAsync(timeout.Token); }
                catch (OperationCanceledException) { process.Kill(entireProcessTree: true); throw; }
                Check(process.ExitCode == 0, $"Cold process {phase} exited with {process.ExitCode}");
            }
        }
        finally { dir.Delete(recursive: true); }
        Console.WriteLine("PASS two independent .NET processes: download then exit; cold list/find/byte seek with HTTP blocked");
    }

    private static async Task ColdWorker(string phase, string directory)
    {
        using var s = new Session(directory);
        if (phase == "save-fixture")
        {
            var row = await s.Start("download", "100");
            await s.AwaitStatus(String(row, "id"), "ready");
            return;
        }
        Check(phase == "offline-play", "Unexpected worker");
        s.NetworkAllowed = false;
        s.Handler.BlockNetwork = true;
        var entries = (await s.Command("list")).GetProperty("entries");
        Check(entries.GetArrayLength() == 1 && String(entries[0], "status") == "ready", "No ready row after exit");
        var file = await s.Command("find", new { id = String(entries[0], "id"), trackId = "100", quality = "lossless" });
        var response = OfflineMedia.Read(s.OpenMedia(String(file, "url"), out var mime), mime, "GET", "bytes=16044-16075");
        using var body = response.Body;
        var samples = new byte[32];
        await body!.ReadExactlyAsync(samples);
        Check(response.Status == 206 && samples.AsSpan().SequenceEqual(s.Handler.Audio.AsSpan(16044, 32)), "Cold-process seek data");
        Check(s.Handler.Requests.IsEmpty && s.Resolutions == 0, "Cold worker resolved a remote source");
    }

    // A test transport for Linux Chromium. Commands and media use the same classes as WinUI.
    // stdin/stdout avoids a listening port and prevents the fixture from contacting any site.
    private static async Task BrowserTransport(string phase, string directory)
    {
        using var s = new Session(directory);
        s.Handler.Audio = Wave.Create(32_000 * 12);
        s.NetworkAllowed = phase == "browser-online";
        s.Handler.BlockNetwork = !s.NetworkAllowed;
        while (await Console.In.ReadLineAsync() is string line)
        {
            using var document = JsonDocument.Parse(line);
            var request = document.RootElement;
            try
            {
                var type = String(request, "type");
                object? result;
                if (type == "offline-request")
                    result = await s.Command(String(request, "command"), request.GetProperty("payload"));
                else if (type == "media")
                {
                    using var source = s.OpenMedia(String(request, "url"), out var mime);
                    var response = OfflineMedia.Read(source, mime, String(request, "method"), request.GetProperty("range").GetString());
                    using var body = response.Body;
                    using var bytes = new MemoryStream();
                    if (body != null) await body.CopyToAsync(bytes);
                    result = new { response.Status, response.Mime, response.Length, response.ContentRange, bytes = bytes.ToArray() };
                }
                else if (type == "http-counts")
                    result = new { metadata = s.Resolutions, total = s.Handler.Requests.Count };
                else throw new InvalidOperationException("invalid_request");
                Console.WriteLine(JsonSerializer.Serialize(new { ok = true, result }, Json));
            }
            catch (Exception ex) { Console.WriteLine(JsonSerializer.Serialize(new { ok = false, error = ex.Message }, Json)); }
        }
    }

    private static async Task PlaybackAndRestart()
    {
        using var s = new Session();
        var capabilities = await s.Command("capabilities");
        Check(capabilities.GetProperty("version").GetInt32() == 1 && !capabilities.GetProperty("cacheEnabled").GetBoolean() &&
              capabilities.GetProperty("maxCacheBytes").GetInt64() == 512L * 1024 * 1024, "First-run defaults");
        var started = await s.Start("download", "101");
        var id = String(started, "id");
        var row = await s.AwaitStatus(id, "ready");
        Check(String(row, "level") == "standard" && String(row, "quality") == "lossless" &&
              row.GetProperty("writtenBytes").GetInt64() == s.Handler.Audio.Length &&
              row.GetProperty("durationMs").GetInt64() == 1000, "Verified actual vs requested quality/size/duration");
        Check(String(await s.Start("download", "101"), "id") == id, "Duplicate download");
        var list = (await s.Command("list")).ToString();
        foreach (var secret in new[] { s.Handler.Digest, s.DirectoryPath, FixtureHandler.Cookie, FixtureHandler.Cdn, "?fixture=", ".media" })
            Check(!list.Contains(secret, StringComparison.OrdinalIgnoreCase), "Private field leaked in list");
        foreach (var file in Directory.GetFiles(s.DirectoryPath, "*.json"))
        {
            var saved = await File.ReadAllTextAsync(file);
            Check(!saved.Contains(FixtureHandler.Cookie) && !saved.Contains(FixtureHandler.Cdn) && !saved.Contains("?fixture="),
                  "Reusable remote credential persisted");
        }

        var beforeRestart = s.Handler.Requests.Count;
        s.NetworkAllowed = false;
        s.Restart();
        var fileRow = await s.Command("find", new { id, trackId = "101", quality = "lossless" });
        var url = String(fileRow, "url");
        foreach (var secret in new[] { s.Handler.Digest, s.DirectoryPath, FixtureHandler.Cookie, FixtureHandler.Cdn, "?fixture=", ".media" })
            Check(!fileRow.ToString().Contains(secret, StringComparison.OrdinalIgnoreCase), "Private field leaked in find");
        var fallback = await s.Command("find", new { trackId = "101", quality = "higher", anyQuality = true });
        Check(String(fallback, "id") == id, "Offline other-quality fallback");
        var bytes = s.Handler.Audio;
        foreach (var (range, start, end) in new (string?, int, int)[] { (null, 0, bytes.Length - 1),
            ("bytes=0-43", 0, 43), ("bytes=388-", 388, bytes.Length - 1),
            ("bytes=-17", bytes.Length - 17, bytes.Length - 1), ("bytes=7-999999", 7, bytes.Length - 1) })
        {
            var response = OfflineMedia.Read(s.OpenMedia(url, out var mime), mime, "GET", range);
            using var body = response.Body;
            Check(response.Status == (range == null ? 200 : 206) && response.Length == end - start + 1 && mime == "audio/wav", "Range status or length");
            if (range != null) Check(response.ContentRange == $"bytes {start}-{end}/{bytes.Length}", "Content-Range");
            Check(body!.CanSeek && body.Length == end - start + 1, "Response stream bounds");
            body.Seek(-1, SeekOrigin.End);
            Check(body.ReadByte() == bytes[end] && body.ReadByte() == -1, "Range relative seek/EOF");
            body.Seek(0, SeekOrigin.Begin);
            using var output = new MemoryStream();
            await body.CopyToAsync(output);
            Check(output.ToArray().AsSpan().SequenceEqual(bytes.AsSpan(start, end - start + 1)), "PCM seek bytes differ");
        }
        var head = OfflineMedia.Read(s.OpenMedia(url, out var headMime), headMime, "HEAD", null);
        Check(head.Status == 200 && head.Length == bytes.Length && head.Body == null, "HEAD response");
        foreach (var range in new[] { "bytes=90-30", "bytes=999999-", "bytes=0-1,3-9", "bytes=-0", "items=0-2" })
        {
            var result = OfflineMedia.Read(s.OpenMedia(url, out var mime), mime, "GET", range);
            Check(result.Status == 416 && result.Body == null && result.ContentRange == $"bytes */{bytes.Length}", "Unsatisfiable range " + range);
        }
        Check(s.Handler.Requests.Count == beforeRestart, "Cold playback contacted network");
        await s.Command("remove", new { id });
        Check((await s.Command("list")).GetProperty("entries").GetArrayLength() == 0, "Removed download still visible");
        Console.WriteLine("PASS protocol download -> restart offline -> find -> full/partial/HEAD/416 -> remove (synthetic PCM WAV)");
    }

    private static async Task QueueAndVerification()
    {
        using var s = new Session();
        s.NetworkAllowed = false;
        var waiting = await s.Start("download", "108");
        await s.AwaitStatus(String(waiting, "id"), "queued");
        Check(!s.Handler.Requests.Any(r => r.Uri.Host == FixtureHandler.Cdn), "Transfer ran without permitted network");
        await s.Command("remove", new { id = String(waiting, "id") });
        s.NetworkAllowed = true;
        var wrongDigest = new byte[s.Handler.Audio.Length];
        s.Handler.ServeMedia = _ => new(HttpStatusCode.OK) { Content = new ByteArrayContent(wrongDigest) };
        var id = String(await s.Start("download", "109"), "id");
        var failure = await s.AwaitStatus(id, "failed");
        Check(String(failure, "error") == "integrity_failed", "MD5 mismatch misclassified");
        var beforeRetry = s.Resolutions;
        s.Handler.ServeMedia = null;
        id = String(await s.Start("download", "109"), "id");
        await s.AwaitStatus(id, "ready");
        Check(s.Resolutions > beforeRetry, "Retry reused original grant");
        // Same-length changes remain detectable on actual file read.
        var media = Path.Combine(s.DirectoryPath, id + ".media");
        await File.WriteAllBytesAsync(media, wrongDigest);
        Check(s.Store.OpenRead(id, out _) == null, "Same-size corruption played");

        s.Handler.ChangeManifest = m => { m["expectedDurationMs"] = 91_000; m["offline"]!["durationMs"] = 91_000; };
        id = String(await s.Start("download", "110"), "id");
        Check(String(await s.AwaitStatus(id, "failed"), "error") == "integrity_failed", "Decoded duration mismatch played");
        s.Handler.ChangeManifest = null;
        s.Handler.ServeMedia = _ => new(HttpStatusCode.OK) { Content = new ByteArrayContent(s.Handler.Audio[..^1]) };
        id = String(await s.Start("download", "111"), "id");
        await s.AwaitStatus(id, "failed");
        Console.WriteLine("PASS queue cancellation, failure/re-resolve/retry, declared length, hash, duration and same-size readback corruption");
    }

    private static async Task TransferLifecycle()
    {
        using var s = new Session();
        using var gate = new PausedAudio(s.Handler.Audio);
        s.Handler.ServeMedia = _ => new(HttpStatusCode.OK) { Content = new StreamContent(gate) };
        var id = String(await s.Start("download", "115"), "id");
        await gate.Paused.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var partial = await s.AwaitStatus(id, "transferring");
        Check(partial.GetProperty("writtenBytes").GetInt64() == 8_000 && partial.GetProperty("bytes").GetInt64() > 8_000,
              "Partial progress was not reported before verification");
        var partialFind = await s.Command("find", new { id, trackId = "115", quality = "lossless" });
        Check(!partialFind.TryGetProperty("url", out _), "Partial transfer was playable");
        await s.Command("remove", new { id });
        await gate.Canceled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Check((await s.Command("list")).GetProperty("entries").GetArrayLength() == 0, "Removed transfer returned to list");

        s.NetworkAllowed = false;
        var pending = String(await s.Start("download", "116"), "id");
        await s.AwaitStatus(pending, "queued");
        s.Restart();
        var interrupted = await s.AwaitStatus(pending, "failed");
        Check(String(interrupted, "error") == "interrupted", "Restart left stale queued task");
        s.NetworkAllowed = true;
        s.Handler.ServeMedia = null;
        await s.AwaitStatus(String(await s.Start("download", "116"), "id"), "ready");
        Console.WriteLine("PASS partial progress, cancel while transferring, interrupted restart and fresh retry");
    }

    private static async Task CacheBudget()
    {
        using var s = new Session();
        await s.Command("set-cache", new { enabled = true, maxBytes = 64L * 1024 * 1024 });
        var download = String(await s.Start("download", "120"), "id");
        await s.AwaitStatus(download, "ready");
        s.Handler.Audio = Wave.Create(33 * 1024 * 1024);
        var older = String(await s.Start("cache", "120"), "id");
        await s.AwaitStatus(older, "ready");
        var newest = String(await s.Start("cache", "121"), "id");
        await s.AwaitStatus(newest, "ready");
        var rows = (await s.Command("list")).GetProperty("entries").EnumerateArray().Select(x => String(x, "id")).ToArray();
        Check(rows.Contains(newest) && rows.Contains(download) && !rows.Contains(older), "LRU crossed cache/download boundary");
        await s.Command("set-cache", new { enabled = false, maxBytes = 64L * 1024 * 1024 });
        s.Restart();
        var snapshot = await s.Command("list");
        Check(!snapshot.GetProperty("cacheEnabled").GetBoolean() && snapshot.GetProperty("entries").GetArrayLength() == 2, "Disable discarded complete cache, or policy did not persist");
        await s.Command("invalidate", new { trackId = "121" });
        await s.Command("set-cache", new { enabled = true, maxBytes = 64L * 1024 * 1024 });
        s.Handler.Audio = Wave.Create(32_000);
        var cache = String(await s.Start("cache", "120"), "id");
        await s.AwaitStatus(cache, "ready");
        await s.Command("clear-cache");
        var last = (await s.Command("list")).GetProperty("entries");
        Check(last.GetArrayLength() == 1 && String(last[0], "id") == download, "clear-cache removed separate manual copy");
        var expired = String(await s.Start("cache", "121"), "id");
        await s.AwaitStatus(expired, "ready");
        // Backdate an existing verified cache in the persisted v1 fixture; no wall-clock delay.
        s.Store.Dispose();
        var indexPath = Path.Combine(s.DirectoryPath, "index-v1.json");
        var index = JsonNode.Parse(await File.ReadAllTextAsync(indexPath))!;
        index["Rows"]![expired]!["VerifiedAt"] = DateTimeOffset.UtcNow.AddDays(-8).ToUnixTimeMilliseconds();
        await File.WriteAllTextAsync(indexPath, index.ToJsonString());
        s.Restart();
        var survivors = (await s.Command("list")).GetProperty("entries");
        Check(survivors.GetArrayLength() == 1 && String(survivors[0], "id") == download, "Seven-day expiry crossed download boundary");
        Console.WriteLine("PASS independent 64 MiB cache LRU, persisted settings, seven-day expiry, track invalidation and clearing");
    }

    private static async Task SharedGrant(Session s)
    {
        // The cross-platform server emits the attested metadata inside data.offline;
        // the PR #27 outer fields are optional in this response.
        s.Handler.ChangeManifest = data => {
            foreach (var key in new[] { "sourceTrackId", "contentLevel", "contentMd5", "expectedDurationMs" })
                data.Remove(key);
        };
        var id = String(await s.Start("download", "137"), "id");
        await s.AwaitStatus(id, "ready");
        var request = s.Handler.Requests.First(r => r.Uri.AbsolutePath.EndsWith("/137/download-url"));
        Check(request.Uri.Query.Contains("offline=windows") && request.Uri.Query.Contains("level=lossless"), "Windows server grant flag");
        s.Handler.ChangeManifest = null;
    }

    private static async Task SourceBoundaries()
    {
        using var s = new Session();
        await s.Command("set-cache", new { enabled = true, maxBytes = 64L * 1024 * 1024 });
        foreach (var mutate in new Action<JsonObject>[] {
            m => m.Remove("offline"), m => m["sourceTrackId"] = "999", m => m["preview"] = true, m => m["access"] = "vip",
            m => m["restrictionReason"] = "trial", m => m["resolvedVia"] = "external",
            m => m["offline"]!["md5"] = new string('a', 32), m => m["offline"]!["level"] = "mining",
            m => { m["url"] = "https://outside.invalid/a"; m["offline"]!["url"] = "https://outside.invalid/a"; }
        })
        {
            s.Handler.ChangeManifest = mutate;
            await Reject(() => s.Start("cache", "130"), "Invalid cache manifest");
        }
        s.Handler.ChangeManifest = null;
        await Reject(() => s.Start("download", "../cache"), "Invalid track ID");
        await Reject(() => s.Start("download", "132", "mining"), "Unsupported quality");
        Check(!s.Handler.Requests.Any(r => r.Uri.Host == FixtureHandler.Cdn), "Rejected source still transferred");
        s.Handler.ServeMedia = _ => {
            var r = new HttpResponseMessage(HttpStatusCode.Found);
            r.Headers.Location = new Uri("https://outside.invalid/media");
            return r;
        };
        var id = String(await s.Start("download", "133"), "id");
        await s.AwaitStatus(id, "failed");
        Check(!s.Handler.Requests.Any(r => r.Uri.Host == "outside.invalid"), "Redirect followed off allowlist");
        s.Handler.ServeMedia = null;
        await SharedGrant(s);
        Console.WriteLine("PASS native source re-resolution, PR27/shared Windows grants, permission/track/metadata checks and CDN redirect/cookie isolation");
    }
}
