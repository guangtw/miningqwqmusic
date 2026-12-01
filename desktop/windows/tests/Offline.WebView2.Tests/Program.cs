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
            SmokeStatus.Log($"Test allow prefix = {reservedPrefix}; product shell = {OfflineWebView.Shell}");
            var documentResponse = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
            string ResourceName(string uri) => !uri.StartsWith(reservedPrefix, StringComparison.Ordinal) ? "outside-prefix"
                : uri.StartsWith(reservedPrefix + "media/", StringComparison.Ordinal) ? "media/<ticket>"
                : new Uri(uri).AbsolutePath;
            string Scope(CoreWebView2WebResourceRequest request, string header)
            {
                if (!request.Headers.Contains(header)) return "absent";
                var value = request.Headers.GetHeader(header);
                if (value.Length == 0) return "empty";
                return Uri.TryCreate(value, UriKind.Absolute, out var u) && u.GetLeftPart(UriPartial.Authority) == new Uri(reservedPrefix).GetLeftPart(UriPartial.Authority)
                    ? "same-origin" : "other";
            }
            // Product intercepts the reserved prefix. Deny everything else, including worker requests.
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += (sender, e) =>
            {
                var request = e.Request;
                var site = request.Headers.Contains("Sec-Fetch-Site") ? request.Headers.GetHeader("Sec-Fetch-Site") : "absent";
                if (site is not ("absent" or "none" or "same-origin" or "same-site" or "cross-site")) site = "other";
                SmokeStatus.Log($"Request {request.Method} {ResourceName(request.Uri)} context={e.ResourceContext} source={e.RequestedSourceKind} sameSender={sender == core} origin={Scope(request, "Origin")} referer={Scope(request, "Referer")} fetchSite={site}");
                if (!e.Request.Uri.StartsWith(reservedPrefix, StringComparison.Ordinal))
                    e.Response = env.CreateWebResourceResponse(null, 403, "Local test", "");
            };
            core.WebResourceResponseReceived += (_, e) =>
            {
                SmokeStatus.Log($"Response {ResourceName(e.Request.Uri)} status={e.Response.StatusCode}");
                if (e.Request.Uri == OfflineWebView.Shell) documentResponse.TrySetResult(e.Response.StatusCode);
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
            ulong? targetNavigation = null;
            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            core.NavigationStarting += (_, e) =>
            {
                SmokeStatus.Log($"Navigation starting id={e.NavigationId} path={ResourceName(e.Uri)}");
                if (e.Uri == OfflineWebView.Shell) targetNavigation = e.NavigationId;
            };
            core.NavigationCompleted += (_, e) =>
            {
                SmokeStatus.Log($"Navigation completed id={e.NavigationId} target={targetNavigation} source={ResourceName(core.Source)} ok={e.IsSuccess} HTTP={e.HttpStatusCode} error={e.WebErrorStatus}");
                if (e.NavigationId == targetNavigation) loaded.TrySetResult(e.IsSuccess);
            };
            SmokeStatus.Log("Navigating to bundled shell");
            core.Navigate(OfflineWebView.Shell);
            if (!await loaded.Task.WaitAsync(TimeSpan.FromSeconds(20))) throw new Exception("Local shell navigation failed.");
            var status = await documentResponse.Task.WaitAsync(TimeSpan.FromSeconds(10));
            if (status != 200 || core.Source != OfflineWebView.Shell) throw new Exception($"Wrong document or shell response (HTTP {status}).");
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
