using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using MiningQwQMusic.Offline;

namespace MiningOfflineSmoke;

public sealed partial class SmokeApp : Application
{
    private Window? window;

    public SmokeApp()
    {
        SmokeStatus.Log("Constructed WinUI Application; initializing App.xaml");
        UnhandledException += (_, e) => SmokeStatus.Log($"Unhandled WinUI exception: {e.Exception}");
        InitializeComponent();
        SmokeStatus.Log("App.xaml initialized");
    }

    protected override async void OnLaunched(LaunchActivatedEventArgs args)
    {
        WebView2? web = null;
        try
        {
            SmokeStatus.Log("OnLaunched; checking Media Foundation");
            if (!NativeLibrary.TryLoad("mfplat.dll", typeof(SmokeApp).Assembly, DllImportSearchPath.System32, out var mf))
            {
                SmokeStatus.Log("SKIP_WINDOWS_WEBVIEW: Windows Media Foundation is unavailable.");
                Environment.ExitCode = 77;
                return;
            }
            NativeLibrary.Free(mf);

            var session = SmokeStatus.CreateSession();
            SmokeStatus.Log("Creating WebView2 control and Window");
            web = new WebView2();
            window = new Window { Content = web };
            window.Activate();
            SmokeStatus.Log("Window activated; seeding private store");
            var directory = Path.Combine(session.FullName, "store");
            await Task.Run(() => SeedAsync(directory));
            var options = new CoreWebView2EnvironmentOptions
            {
                AllowSingleSignOnUsingOSPrimaryAccount = false,
                AdditionalBrowserArguments = "--host-resolver-rules=\"MAP * ~NOTFOUND\" --no-proxy-server --disable-background-networking --autoplay-policy=no-user-gesture-required"
            };
            SmokeStatus.Log("Private store ready; creating isolated WebView2 environment");
            CoreWebView2Environment env;
            try { env = await CoreWebView2Environment.CreateWithOptionsAsync(null, Path.Combine(session.FullName, "web"), options); }
            catch (Exception ex) when (ex.HResult == unchecked((int)0x80070002))
            {
                SmokeStatus.Log("SKIP_WINDOWS_WEBVIEW: WebView2 Runtime is not installed.");
                Environment.ExitCode = 77;
                return;
            }
            SmokeStatus.Log($"Creating WebView2 controller using {env.BrowserVersionString}");
            await web.EnsureCoreWebView2Async(env);
            var core = web.CoreWebView2;
            var mediaRange = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var result = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var reservedPrefix = new Uri(new Uri(OfflineWebView.Shell), ".").AbsoluteUri;
            // Product intercepts the reserved prefix. Deny everything else, including worker requests.
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += (_, e) =>
            {
                if (!e.Request.Uri.StartsWith(reservedPrefix, StringComparison.Ordinal))
                    e.Response = env.CreateWebResourceResponse(null, 403, "Local test", "");
            };
            core.WebResourceResponseReceived += (_, e) =>
            {
                if (e.Request.Uri.StartsWith(reservedPrefix + "media/", StringComparison.Ordinal) &&
                    e.Response.StatusCode == 206 && e.Response.Headers.Contains("Content-Range"))
                    mediaRange.TrySetResult(e.Response.Headers.GetHeader("Content-Range"));
            };
            core.WebMessageReceived += (_, e) =>
            {
                if (e.Source != OfflineWebView.Shell) return;
                using var message = JsonDocument.Parse(e.WebMessageAsJson);
                if (message.RootElement.TryGetProperty("type", out var type) && type.GetString() == "offline-smoke")
                    result.TrySetResult(e.WebMessageAsJson);
            };
            using var blocked = new DenyNetwork();
            using var offline = new OfflineWebView(window.DispatcherQueue, directory, blocked);
            await offline.AttachAsync(core);
            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            core.NavigationCompleted += (_, e) => loaded.TrySetResult(e.IsSuccess && e.HttpStatusCode == 200);
            SmokeStatus.Log("Navigating to bundled shell");
            core.Navigate(OfflineWebView.Shell);
            if (!await loaded.Task.WaitAsync(TimeSpan.FromSeconds(20))) throw new Exception("Local shell navigation failed.");
            SmokeStatus.Log("Bundled shell loaded; exercising handshake, decode and seek");
            await core.ExecuteScriptAsync(await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "smoke.js")));
            var json = await result.Task.WaitAsync(TimeSpan.FromSeconds(45));
            using var report = JsonDocument.Parse(json);
            if (!report.RootElement.GetProperty("ok").GetBoolean() || blocked.Calls != 0) throw new Exception(json);
            var range = await mediaRange.Task.WaitAsync(TimeSpan.FromSeconds(10));
            SmokeStatus.Log($"PASS_WINDOWS_WEBVIEW: WebView2 {env.BrowserVersionString}, {range}, {json}");
            Environment.ExitCode = 0;
        }
        catch (Exception ex) { SmokeStatus.Log($"FAIL_WINDOWS_WEBVIEW: {ex}"); Environment.ExitCode = 1; }
        finally { web?.Close(); window?.Close(); Exit(); }
    }

    private static async Task SeedAsync(string directory)
    {
        var pcm = Wave.Create(12 * 32000);
        var asset = new OfflineAsset("standard", "audio/wav", pcm.Length, Convert.ToHexString(MD5.HashData(pcm)).ToLowerInvariant(),
            12000, _ => Task.FromResult<Stream>(new MemoryStream(pcm, false)));
        using var store = new OfflineStore(directory, OfflineDuration.ReadAsync, _ => true);
        store.Start(new OfflineRequest("download", "123", "Synthetic PCM", "Windows smoke", "standard", true), asset);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(35));
        while (true)
        {
            var row = store.List().Entries.Single();
            if (row.Status == "ready") return;
            if (row.Status == "failed") throw new Exception($"Synthetic sample failed native verification: {row.Error}");
            await Task.Delay(50, timeout.Token);
        }
    }

    private sealed class DenyNetwork : HttpMessageHandler
    {
        public int Calls;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Interlocked.Increment(ref Calls);
            throw new InvalidOperationException("Unexpected native network request in cold shell.");
        }
    }
}
