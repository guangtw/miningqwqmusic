namespace MiningQwQMusic.Offline;

/// <summary>One instance per desktop app. Native callers run file operations off the WebView thread.</summary>
internal sealed class OfflineStore : IDisposable
{
    private sealed class Job
    {
        internal readonly CancellationTokenSource Stop = new();
        internal long Progress;
    }

    private sealed class NetworkChangedException : Exception { }

    private readonly object gate = new();
    private readonly Dictionary<string, Job> jobs = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> cacheRequests = new(StringComparer.Ordinal);
    private long nextCacheRequest;
    private readonly OfflineFiles files;
    private readonly FileStream ownership;
    private readonly Func<string, CancellationToken, Task<long>> durationProbe;
    private readonly Func<bool, bool> networkAllowed;
    private OfflineIndex index;
    private bool disposed;

    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal OfflineStore(string directory, Func<string, CancellationToken, Task<long>> readDurationMs,
        Func<bool, bool> networkAllowed)
    {
        files = new OfflineFiles(directory);
        durationProbe = readDurationMs;
        this.networkAllowed = networkAllowed;
        ownership = files.Claim();
        try
        {
            index = files.ReadIndex();
            var next = Copy();
            foreach (var group in index.Rows.Values.Where(Cache).GroupBy(row => row.Entry.TrackId))
            {
                var ordered = group.OrderByDescending(row => row.Entry.CreatedAt).ToArray();
                var latest = ordered[0];
                var ambiguous = ordered.Length > 1 && ordered[1].Entry.CreatedAt == latest.Entry.CreatedAt;
                foreach (var row in ordered) if (ambiguous || row != latest) next.Rows.Remove(row.Entry.Id);
            }
            foreach (var (id, row) in index.Rows)
            {
                // The fresh authenticated resolver is needed to retry; source credentials never survive a restart.
                if (Active(row) && next.Rows.ContainsKey(id)) next.Rows[id] = Failed(row, "interrupted");
            }
            if (next.Rows.Count != index.Rows.Count || next.Rows.Any(pair => !Equals(pair.Value, index.Rows[pair.Key]))) Commit(next);
            Refresh();
            files.CleanOrphans(index);
        }
        catch { ownership.Dispose(); throw; }
    }

    private static bool Active(StoredAudio row) => row.Entry.Status is "queued" or "transferring";
    private static bool Cache(StoredAudio row) => row.Entry.Kind == "cache";
    private static StoredAudio Failed(StoredAudio row, string error) =>
        row with { Entry = row.Entry with { Status = "failed", Error = error, WrittenBytes = 0 } };
    private OfflineIndex Copy() => index with { Rows = new(index.Rows, StringComparer.Ordinal) };

    // Write the replacement index before erasing any previous content. On crash startup sweeps unreferenced files.
    private void Commit(OfflineIndex next)
    {
        files.Save(next);
        var previous = index;
        index = next;
        foreach (var (id, old) in previous.Rows)
        {
            if (next.Rows.TryGetValue(id, out var row))
            {
                if (old.Entry.Status == "ready" && row.Entry.Status == "failed") OfflineFiles.TryDelete(files.Media(id));
                continue;
            }
            if (jobs.Remove(id, out var job)) job.Stop.Cancel();
            OfflineFiles.TryDelete(files.Media(id));
        }
    }

    private static void TrimCache(OfflineIndex next, long incoming)
    {
        var ready = next.Rows.Values.Where(row => Cache(row) && row.Entry.Status == "ready")
            .OrderBy(row => row.Entry.LastUsedAt).ThenBy(row => row.VerifiedAt).ToArray();
        long used = ready.Sum(row => row.Entry.Bytes) + incoming;
        foreach (var row in ready)
        {
            if (used <= next.MaxCacheBytes) break;
            used -= row.Entry.Bytes;
            next.Rows.Remove(row.Entry.Id);
        }
    }

    private void Refresh()
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        var next = Copy();
        long oldest = Now - (long)TimeSpan.FromDays(7).TotalMilliseconds;
        foreach (var (id, row) in index.Rows)
        {
            if (row.Entry.Status != "ready") continue;
            if (Cache(row) && row.VerifiedAt <= oldest) next.Rows.Remove(id);
            else if (!files.HasExpectedLength(row.Entry))
            {
                if (Cache(row)) next.Rows.Remove(id);
                else next.Rows[id] = Failed(row, File.Exists(files.Media(id)) ? "integrity_failed" : "file_missing");
            }
        }
        TrimCache(next, 0);
        if (next.Rows.Count != index.Rows.Count || next.Rows.Any(pair => !Equals(pair.Value, index.Rows[pair.Key])))
            Commit(next);
    }

    private OfflineCapabilities Settings() => new(1, index.CacheEnabled, index.MaxCacheBytes);
    internal OfflineCapabilities Capabilities()
    {
        lock (gate) { ObjectDisposedException.ThrowIf(disposed, this); return Settings(); }
    }

    internal OfflineLibrary List()
    {
        lock (gate)
        {
            Refresh();
            var entries = index.Rows.Values.OrderByDescending(row => row.Entry.CreatedAt)
                .Select(row => jobs.TryGetValue(row.Entry.Id, out var job)
                    ? row.Entry with { WrittenBytes = Interlocked.Read(ref job.Progress) } : row.Entry).ToArray();
            return new(1, index.CacheEnabled, index.MaxCacheBytes, entries);
        }
    }

    private bool Eligible(bool unmeteredOnly)
    {
        try { return networkAllowed(unmeteredOnly); }
        catch { return false; } // Unknown connectivity cannot authorize a transfer on a metered link.
    }

    internal bool CanStartCache() => Capabilities().CacheEnabled && Eligible(true);

    internal long BeginCache(string trackId)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var token = ++nextCacheRequest;
            cacheRequests[trackId] = token;
            return token;
        }
    }

    internal OfflineEntry? Start(OfflineRequest request, OfflineAsset asset, long? cacheRequest = null)
    {
        OfflineFiles.CheckSource(request, asset);
        bool cache = request.Kind == "cache";
        lock (gate)
        {
            Refresh();
            if (cache && (!cacheRequest.HasValue || !cacheRequests.TryGetValue(request.TrackId, out var current) || current != cacheRequest))
                throw new InvalidOperationException("interrupted");
            if (cache) cacheRequests.Remove(request.TrackId);
            if (cache && (!index.CacheEnabled || asset.Bytes > index.MaxCacheBytes || !Eligible(true))) return null;
            var sameTrack = cache ? index.Rows.Values.Where(row => Cache(row) && row.Entry.TrackId == request.TrackId).ToArray() : Array.Empty<StoredAudio>();
            var existing = index.Rows.Values.FirstOrDefault(row => row.Entry.Kind == request.Kind &&
                row.Entry.TrackId == request.TrackId && row.Entry.Quality == request.Quality);
            if (existing != null && existing.Entry.Status != "failed" &&
                (!cache || (sameTrack.Length == 1 && string.Equals(existing.Md5, asset.Md5, StringComparison.OrdinalIgnoreCase))))
                return existing.Entry;
            int pending = index.Rows.Values.Count(row => row != existing && !sameTrack.Contains(row) && Cache(row) == cache && Active(row));
            if (pending >= (cache ? 1 : 3)) throw new InvalidOperationException("queue_full");
            if (!files.SpaceAvailable(asset.Bytes)) throw new InvalidOperationException("space_low");

            string id = Guid.NewGuid().ToString("D");
            long now = Now;
            var entry = new OfflineEntry(id, request.Kind, request.TrackId, Limited(request.Name), Limited(request.Artist),
                asset.DurationMs, request.Quality, asset.Level, asset.Mime, asset.Bytes, 0, "queued", null, now, now);
            var stored = new StoredAudio(entry, asset.Md5.ToLowerInvariant(), 0);
            var next = Copy();
            if (cache) foreach (var old in sameTrack) next.Rows.Remove(old.Entry.Id);
            else if (existing != null) next.Rows.Remove(existing.Entry.Id);
            next.Rows.Add(id, stored);
            Commit(next);
            var job = new Job();
            jobs.Add(id, job);
            _ = Task.Run(() => TransferAsync(stored, asset, cache || request.UnmeteredOnly, job));
            return entry;
        }
    }

    private static string Limited(string? text) => text is { Length: > 256 } ? text[..256] : text ?? "";

    private void SetStatus(string id, Job job, string status)
    {
        lock (gate)
        {
            job.Stop.Token.ThrowIfCancellationRequested();
            var next = Copy();
            var row = next.Rows[id];
            next.Rows[id] = row with { Entry = row.Entry with { Status = status } };
            Commit(next);
        }
    }

    private async Task TransferAsync(StoredAudio row, OfflineAsset asset, bool unmeteredOnly, Job job)
    {
        string id = row.Entry.Id;
        string staging = files.Part(row.Entry);
        var token = job.Stop.Token;
        try
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                while (!Eligible(unmeteredOnly)) await Task.Delay(1000, token);
                SetStatus(id, job, "transferring");
                try
                {
                    await CopyAsync(asset, staging, job, unmeteredOnly, token);
                    break;
                }
                catch (NetworkChangedException)
                {
                    OfflineFiles.TryDelete(staging);
                    Interlocked.Exchange(ref job.Progress, 0);
                    SetStatus(id, job, "queued");
                }
            }
            await OfflineFiles.VerifyAsync(staging, row, durationProbe, token);
            lock (gate)
            {
                token.ThrowIfCancellationRequested();
                var next = Copy();
                if (Cache(row))
                {
                    if (row.Entry.Bytes > next.MaxCacheBytes || !next.CacheEnabled)
                    {
                        next.Rows.Remove(id);
                        Commit(next);
                        return;
                    }
                    TrimCache(next, row.Entry.Bytes);
                }
                File.Move(staging, files.Media(id));
                long verified = Now;
                next.Rows[id] = row with
                {
                    Entry = row.Entry with { Status = "ready", WrittenBytes = row.Entry.Bytes, LastUsedAt = verified },
                    VerifiedAt = verified
                };
                // A failed index write leaves no visible ready row; the orphan is removed on failure/restart.
                Commit(next);
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception ex)
        {
            lock (gate)
            {
                if (!disposed && index.Rows.TryGetValue(id, out var current) && Active(current))
                {
                    var code = ex switch
                    {
                        InvalidDataException { Message: "unsupported_source" } => "unsupported_source",
                        InvalidDataException => "integrity_failed",
                        IOException io when (io.HResult & 0xffff) is 28 or 39 or 112 => "space_low",
                        UnauthorizedAccessException => "storage_unavailable",
                        _ => "transfer_failed"
                    };
                    var next = Copy();
                    next.Rows[id] = Failed(current, code);
                    try { Commit(next); }
                    catch (IOException) { index = next; }
                    catch (UnauthorizedAccessException) { index = next; }
                    OfflineFiles.TryDelete(files.Media(id));
                }
            }
        }
        finally
        {
            OfflineFiles.TryDelete(staging);
            lock (gate) { jobs.Remove(id); job.Stop.Dispose(); }
        }
    }

    private async Task CopyAsync(OfflineAsset asset, string staging, Job job, bool unmeteredOnly, CancellationToken token)
    {
        if (!Eligible(unmeteredOnly)) throw new NetworkChangedException();
        Stream opened;
        try { opened = await asset.Open(token); }
        catch (Exception ex) when ((ex is IOException or HttpRequestException) && !Eligible(unmeteredOnly))
        { throw new NetworkChangedException(); }
        using var input = opened;
        using var output = new FileStream(staging, FileMode.Create, FileAccess.Write, FileShare.None, 65536, useAsync: true);
        var buffer = new byte[65536];
        long total = 0;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            if (!Eligible(unmeteredOnly)) throw new NetworkChangedException();
            int count;
            try { count = await input.ReadAsync(buffer.AsMemory(), token); }
            catch (Exception ex) when ((ex is IOException or HttpRequestException) && !Eligible(unmeteredOnly))
            { throw new NetworkChangedException(); }
            if (count == 0) break;
            total += count;
            if (total > asset.Bytes) throw new InvalidDataException("integrity_failed");
            await output.WriteAsync(buffer.AsMemory(0, count), token);
            Interlocked.Exchange(ref job.Progress, total);
        }
        if (total != asset.Bytes) throw new InvalidDataException("integrity_failed");
        output.Flush(flushToDisk: true);
    }

    internal OfflineCapabilities SetCache(bool enabled, long maxBytes)
    {
        if (maxBytes is < 64 * OfflineFiles.MiB or > 1024 * OfflineFiles.MiB) throw new InvalidOperationException("invalid_request");
        lock (gate)
        {
            Refresh();
            var next = Copy() with { CacheEnabled = enabled, MaxCacheBytes = maxBytes };
            if (!enabled) cacheRequests.Clear();
            foreach (var (id, row) in index.Rows)
                if (Cache(row) && row.Entry.Status != "ready" && (!enabled || row.Entry.Bytes > maxBytes)) next.Rows.Remove(id);
            TrimCache(next, 0);
            Commit(next);
            return Settings();
        }
    }

    internal void ClearCache() { lock (gate) { cacheRequests.Clear(); RemoveWhere(Cache); } }
    internal void Invalidate(string trackId)
    {
        if (!OfflineFiles.ValidTrack(trackId)) throw new InvalidOperationException("invalid_request");
        lock (gate) { cacheRequests.Remove(trackId); RemoveWhere(row => Cache(row) && row.Entry.TrackId == trackId); }
    }
    internal void Remove(string id)
    {
        if (!OfflineFiles.ValidId(id)) throw new InvalidOperationException("invalid_request");
        lock (gate)
        {
            if (index.Rows.TryGetValue(id, out var row) && Cache(row)) cacheRequests.Remove(row.Entry.TrackId);
            RemoveWhere(row => row.Entry.Id == id);
        }
    }
    private void RemoveWhere(Func<StoredAudio, bool> predicate)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var next = Copy();
            foreach (var (id, row) in index.Rows) if (predicate(row)) next.Rows.Remove(id);
            if (index.Rows.Count != next.Rows.Count) Commit(next);
        }
    }

    internal OfflineEntry? Find(string trackId, string quality, string? id = null, string? md5 = null, bool anyQuality = false)
    {
        if (!OfflineFiles.ValidTrack(trackId) || !OfflineFiles.Levels.Contains(quality) ||
            (id != null && !OfflineFiles.ValidId(id)) || (md5 != null && !OfflineFiles.ValidMd5(md5)))
            throw new InvalidOperationException("invalid_request");
        lock (gate)
        {
            Refresh();
            var next = Copy();
            StoredAudio? best = null;
            int bestRank = -1;
            foreach (var (key, row) in index.Rows)
            {
                var e = row.Entry;
                if (e.TrackId != trackId || (id != null && id != key)) continue;
                bool requested = e.Quality == quality, actual = e.Level == quality;
                if (!anyQuality && !requested && !actual) continue;
                if (md5 != null && !string.Equals(md5, row.Md5, StringComparison.OrdinalIgnoreCase))
                {
                    if (requested && Cache(row)) next.Rows.Remove(key);
                    continue;
                }
                if (e.Status != "ready") continue;
                int rank = (requested ? 4 : actual ? 2 : 0) + (Cache(row) ? 0 : 1);
                if (rank > bestRank) { best = row; bestRank = rank; }
            }
            if (best != null)
            {
                best = best with { Entry = best.Entry with { LastUsedAt = Now } };
                next.Rows[best.Entry.Id] = best;
            }
            if (best != null || next.Rows.Count != index.Rows.Count) Commit(next);
            return best?.Entry;
        }
    }

    internal Stream? OpenRead(string id, out string mime)
    {
        mime = "";
        if (!OfflineFiles.ValidId(id)) return null;
        StoredAudio row;
        lock (gate)
        {
            Refresh();
            if (!index.Rows.TryGetValue(id, out var found) || found.Entry.Status != "ready") return null;
            row = found;
        }

        // Never hold the state lock while hashing a potentially large file. The same open handle
        // is rewound for playback, so a path replacement cannot substitute bytes after verification.
        Stream? stream = null;
        string error = "file_missing";
        try { stream = files.OpenVerified(row); }
        catch (InvalidDataException) { error = "integrity_failed"; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { error = "storage_unavailable"; }
        lock (gate)
        {
            if (disposed || !index.Rows.TryGetValue(id, out var current) || current.Entry.Status != "ready")
            {
                stream?.Dispose();
                return null;
            }
            if (stream != null) { mime = current.Entry.Mime; return stream; }
            var next = Copy();
            if (Cache(row)) next.Rows.Remove(id); else next.Rows[id] = Failed(current, error);
            Commit(next);
            return null;
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            foreach (var job in jobs.Values) job.Stop.Cancel();
            ownership.Dispose();
        }
    }
}
