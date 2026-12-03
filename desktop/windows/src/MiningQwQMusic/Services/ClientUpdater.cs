using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace MiningQwQMusic.Services;

internal sealed class ClientUpdater(Action<string, string, int> notify)
{
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
        { Timeout = TimeSpan.FromMinutes(5) };
    private static readonly string Cache = Path.Combine(AppPreferences.DataDirectory, "Updates");
    private static readonly Version Installed = typeof(ClientUpdater).Assembly.GetName().Version!;
    private const long MaxSize = 256L * 1024 * 1024;
    private string phase = "idle", version = "";
    private int percent;
    private string? verifiedHash;
    private CancellationTokenSource? transfer;
    private bool cancelledByUser;

    public void Report() => notify(phase, version, percent);
    private void Set(string state, int progress = 0)
    {
        phase = state;
        percent = progress;
        Report();
    }

    public void Cancel() { cancelledByUser = true; transfer?.Cancel(); }
    private string Filename => $"MiningQwQMusic-Windows-{version}-x64-Setup.exe";

    public async Task<bool> DownloadAsync(string expected, CancellationToken lifetime)
    {
        if (transfer != null || phase == "installing" || !Regex.IsMatch(expected, @"^\d{1,6}\.\d{1,6}\.\d{1,6}\z") ||
            !Version.TryParse(expected, out var target) || target <= Installed) return false;
        version = expected;
        verifiedHash = null;
        cancelledByUser = false;
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
        cancel.CancelAfter(TimeSpan.FromHours(2));
        transfer = cancel;
        var token = cancel.Token;
        string? partial = null;
        try
        {
            Set("downloading");
            using var metadata = await Http.GetAsync(new Uri(NavigationPolicy.Home, "api/downloads/windows/latest"), token);
            metadata.EnsureSuccessStatusCode();
            using var json = JsonDocument.Parse(await metadata.Content.ReadAsStringAsync(token));
            var release = json.RootElement.GetProperty("data");
            var asset = release.GetProperty("artifacts").EnumerateArray().Single(a => a.GetProperty("variant").GetString() == "installer");
            string url = "/downloads/clients/" + Filename;
            string hash = asset.GetProperty("sha256").GetString() ?? "";
            long size = asset.GetProperty("size").GetInt64();
            if (release.GetProperty("platform").GetString() != "windows" || release.GetProperty("version").GetString() != version ||
                asset.GetProperty("fileName").GetString() != Filename || asset.GetProperty("url").GetString() != url ||
                size is <= 0 or > MaxSize || !Regex.IsMatch(hash, @"^[a-f0-9]{64}\z")) throw new InvalidDataException();
            Directory.CreateDirectory(Cache);
            var output = Path.Combine(Cache, "Setup.exe");
            if (!File.Exists(output) || new FileInfo(output).Length != size || !await MatchesAsync(output, hash, token))
            {
                partial = output + ".part";
                await DownloadFileAsync(new Uri(NavigationPolicy.Home, url), partial, size, token);
                Set("verifying", 100);
                if (!await MatchesAsync(partial, hash, token)) throw new InvalidDataException();
                File.Move(partial, output, true);
            }
            verifiedHash = hash;
            Set("ready", 100);
            return true;
        }
        catch (OperationCanceledException) { Set(cancelledByUser || lifetime.IsCancellationRequested ? "idle" : "error"); }
        catch (Exception ex) { Diagnostics.Log("下载客户端更新", ex); Set("error"); }
        finally
        {
            transfer = null;
            if (partial != null) try { File.Delete(partial); } catch (IOException) {} catch (UnauthorizedAccessException) {}
        }
        return false;
    }

    private async Task DownloadFileAsync(Uri url, string partial, long size, CancellationToken token)
    {
        await using var file = new FileStream(partial, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true);
        var buffer = new byte[81920];
        for (int stalled = 0, attempts = 0; stalled < 3 && attempts < 128; attempts++)
        {
            long offset = file.Position;
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            if (offset > 0) request.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(offset, null);
            using var idle = CancellationTokenSource.CreateLinkedTokenSource(token);
            try
            {
                idle.CancelAfter(TimeSpan.FromSeconds(45));
                using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, idle.Token);
                var range = response.Content.Headers.ContentRange;
                if (offset == 0 ? response.StatusCode != HttpStatusCode.OK :
                    response.StatusCode != HttpStatusCode.PartialContent || range?.From != offset ||
                    range.To != size - 1 || range.Length != size || range.Unit != "bytes")
                    throw new HttpRequestException("Unexpected installer response");
                using var input = await response.Content.ReadAsStreamAsync(idle.Token);
                int count;
                while ((count = await input.ReadAsync(buffer, idle.Token)) > 0)
                {
                    if (file.Position + count > size) throw new InvalidDataException("Oversized installer");
                    await file.WriteAsync(buffer.AsMemory(0, count), token);
                    var value = (int)(100 * file.Position / size);
                    if (value != percent) Set("downloading", value);
                    idle.CancelAfter(TimeSpan.FromSeconds(45));
                }
                if (file.Position == size) return;
            }
            catch (HttpRequestException) { token.ThrowIfCancellationRequested(); }
            catch (HttpIOException) { token.ThrowIfCancellationRequested(); }
            catch (OperationCanceledException) when (!token.IsCancellationRequested) { }
            token.ThrowIfCancellationRequested();
            stalled = file.Position - offset >= 65536 ? 0 : stalled + 1;
        }
        throw new IOException("Incomplete installer download");
    }

    private static async Task<bool> MatchesAsync(string path, string hash, CancellationToken token)
    {
        using var file = File.OpenRead(path);
        return Convert.ToHexString(await SHA256.HashDataAsync(file, token)).Equals(hash, StringComparison.OrdinalIgnoreCase);
    }

    public async Task<bool> InstallAsync(string expected, Func<Task<bool>> confirm, CancellationToken token)
    {
        if (phase != "ready" || version != expected || verifiedHash == null) return false;
        Set("installing", 100);
        try
        {
            if (!await confirm()) { Set("ready", 100); return false; }
            var path = Path.Combine(Cache, "Setup.exe");
            using var locked = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (!Convert.ToHexString(await SHA256.HashDataAsync(locked, token)).Equals(verifiedHash, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();
            using var installer = Process.Start(new ProcessStartInfo(path) { UseShellExecute = false, Arguments = "/SILENT /SP- /NORESTART /MININGUPDATE=1 /LOG" });
            if (installer == null) throw new IOException();
            return true;
        }
        catch (Exception ex) { Diagnostics.Log("打开客户端安装器", ex); Set("error"); return false; }
    }
}
