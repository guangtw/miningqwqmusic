using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using MiningQwQMusic.Services;

// Use the production updater with a loopback catalog and an isolated cache.
var port = new TcpListener(IPAddress.Loopback, 0);
port.Start();
NavigationPolicy.Home = new Uri($"http://127.0.0.1:{((IPEndPoint)port.LocalEndpoint).Port}/");
port.Stop();
using var server = new HttpListener();
server.Prefixes.Add(NavigationPolicy.Home.AbsoluteUri);
server.Start();
const string version = "1.0.1", name = "MiningQwQMusic-Windows-1.0.1-x64-Setup.exe";
const string url = "/downloads/clients/" + name;
byte[] bytes = new byte[320000];
Random.Shared.NextBytes(bytes);
var digest = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
var payload = bytes;
bool interruptDownload = false, resumed = false;
var serving = Task.Run(async () => {
    while (server.IsListening) {
        var request = await server.GetContextAsync();
        byte[] body = request.Request.Url!.AbsolutePath switch {
            "/api/downloads/windows/latest" => JsonSerializer.SerializeToUtf8Bytes(new { data = new { platform = "windows", version,
                artifacts = new[] { new { variant = "installer", fileName = name, url, size = bytes.Length, sha256 = digest } } } }),
            url => payload,
            _ => throw new InvalidOperationException("Unexpected path")
        };
        if (request.Request.Url!.AbsolutePath == url && interruptDownload) {
            if (request.Request.Headers["Range"] == "bytes=8192-") {
                request.Response.StatusCode = 206;
                request.Response.Headers["Content-Range"] = $"bytes 8192-{bytes.Length - 1}/{bytes.Length}";
                body = bytes[8192..];
                resumed = true;
            } else body = bytes[..8192];
        }
        try {
            request.Response.ContentLength64 = body.Length;
            await request.Response.OutputStream.WriteAsync(body);
        } catch (HttpListenerException) { /* cancelled transfer */ }
        finally { request.Response.Close(); }
    }
});
var phases = new List<string>();
bool cancelOnStart = false;
ClientUpdater updater = null!;
updater = new ClientUpdater((phase, _, _) => {
    phases.Add(phase);
    if (cancelOnStart && phase == "downloading") updater!.Cancel();
});
var file = Path.Combine(AppPreferences.DataDirectory, "Updates", "Setup.exe");
try {
    await updater.DownloadAsync("1.0.0", default);
    if (phases.Count != 0) throw new Exception("Offered a non-upgrade");
    cancelOnStart = true;
    await updater.DownloadAsync(version, default);
    if (phases.Last() != "idle") throw new Exception("Cancellation failed");
    cancelOnStart = false;
    payload = new byte[bytes.Length];
    await updater.DownloadAsync(version, default);
    if (phases.Last() != "error" || File.Exists(file) || File.Exists(file + ".part")) throw new Exception("Invalid hash accepted");
    payload = bytes;
    interruptDownload = true;
    await updater.DownloadAsync(version, default);
    if (!resumed || phases.Last() != "ready" || !phases.Contains("verifying") || !File.ReadAllBytes(file).SequenceEqual(bytes))
        throw new Exception("Retry did not produce verified installer");
    if (await updater.InstallAsync(version, () => Task.FromResult(false), default) || phases.Last() != "ready")
        throw new Exception("Cancelled install lost verified package");
    File.WriteAllText(file, "modified");
    if (await updater.InstallAsync(version, () => Task.FromResult(true), default) || phases.Last() != "error")
        throw new Exception("Installer modification undetected");
    Console.WriteLine("PASS_WINDOWS_UPDATE: downgrade, cancel, corrupt package, retry, declined install, pre-launch recheck");
} finally {
    server.Stop();
    try { await serving; } catch (HttpListenerException) {} catch (ObjectDisposedException) {}
    Directory.Delete(AppPreferences.DataDirectory, recursive: true);
}
namespace MiningQwQMusic.Services {
    internal static class NavigationPolicy { internal static Uri Home = null!; }
    internal static class Diagnostics { internal static void Log(string message, Exception error) => Console.WriteLine(message + " " + error.GetType().Name); }
    internal static class AppPreferences { internal static string DataDirectory = Directory.CreateTempSubdirectory("MiningUpdateTest-").FullName; }
}
