using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.Web.WebView2.Core;
using MiningQwQMusic.Services;
using Windows.Networking.Connectivity;
using Windows.Foundation;

namespace MiningQwQMusic.Offline;

internal sealed class OfflineWebView : IDisposable
{
    internal const string Prefix = "/__mining_offline__/";
    internal static readonly string Shell = new Uri(NavigationPolicy.Home, Prefix + "index.html").AbsoluteUri;

    private readonly OfflineStore store;
    private readonly OfflineSource source;
    private readonly DispatcherQueue dispatcher;
    private readonly Dictionary<string, (string Mime, byte[] Bytes)> assets;
    private readonly SemaphoreSlim calls = new(32);
    private CoreWebView2? core;
    private TypedEventHandler<CoreWebView2, CoreWebView2WebResourceRequestedEventArgs>? resourceHandler;
    private TypedEventHandler<CoreWebView2, CoreWebView2WebMessageReceivedEventArgs>? messageHandler;
    private bool disposed;
    private CancellationTokenSource document = new();
    private readonly Dictionary<string, string> tickets = new();
    private readonly object ticketLock = new();

    internal static bool NetworkAllowed(bool unmeteredOnly)
    {
        try
        {
            var profile = NetworkInformation.GetInternetConnectionProfile();
            if (profile?.GetNetworkConnectivityLevel() != NetworkConnectivityLevel.InternetAccess) return false;
            if (!unmeteredOnly) return true;
            var cost = profile.GetConnectionCost();
            return cost.NetworkCostType == NetworkCostType.Unrestricted && !cost.Roaming
                && !cost.OverDataLimit && !cost.ApproachingDataLimit && !cost.BackgroundDataUsageRestricted;
        }
        catch { return false; }
    }

    internal OfflineWebView(DispatcherQueue dispatcher)
        : this(dispatcher, Path.Combine(AppPreferences.DataDirectory, "OfflineAudio"), null) { }

    internal OfflineWebView(DispatcherQueue dispatcher, string storeDirectory, HttpMessageHandler? http)
    {
        this.dispatcher = dispatcher;
        var directory = Path.Combine(AppContext.BaseDirectory, "Assets");
        assets = new()
        {
            ["index.html"] = ("text/html; charset=utf-8", File.ReadAllBytes(Path.Combine(directory, "offline-shell.html"))),
            ["offline-shell.js"] = ("text/javascript; charset=utf-8", File.ReadAllBytes(Path.Combine(directory, "offline-shell.js")))
        };
        foreach (var css in new[] { "tokens.css", "app.css", "motion.css", "refresh.css" })
            assets[css] = ("text/css; charset=utf-8", File.ReadAllBytes(Path.Combine(directory, css)));
        store = new OfflineStore(storeDirectory, OfflineDuration.ReadAsync, NetworkAllowed);
        source = new OfflineSource(CookiesAsync, http);
    }

    internal async Task AttachAsync(CoreWebView2 next)
    {
        var script = await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "Assets", "offline-bridge.js"));
        core = next;
        next.AddWebResourceRequestedFilter(new Uri(NavigationPolicy.Home, Prefix + "*").AbsoluteUri,
            CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        // WinRT may wrap the event sender in a different managed object for the same COM controller.
        // Capture the registered controller so stale callbacks can still be rejected after replacement.
        resourceHandler = (_, args) => ResourceRequested(next, args);
        messageHandler = (_, args) => MessageReceived(next, args);
        next.WebResourceRequested += resourceHandler;
        next.WebMessageReceived += messageHandler;
        await next.AddScriptToExecuteOnDocumentCreatedAsync(script);
    }

    internal void Detach()
    {
        ChangeDocument();
        if (core is { } old)
        {
            core = null;
            try
            {
                old.WebResourceRequested -= resourceHandler;
                old.WebMessageReceived -= messageHandler;
            }
            catch (System.Runtime.InteropServices.COMException) { } // A failed renderer may already be disconnected.
            resourceHandler = null;
            messageHandler = null;
        }
    }

    internal void ChangeDocument()
    {
        lock (ticketLock)
        {
            var previous = document;
            document = new();
            previous.Cancel();
            previous.Dispose();
            tickets.Clear();
        }
    }

    private string IssueUrl(string entry, CancellationToken token)
    {
        lock (ticketLock)
        {
            token.ThrowIfCancellationRequested();
            var existing = tickets.FirstOrDefault(pair => pair.Value == entry).Key;
            if (existing is null)
            {
                if (tickets.Count >= 256) tickets.Remove(tickets.Keys.First());
                existing = Guid.NewGuid().ToString("N");
                tickets.Add(existing, entry);
            }
            return new Uri(NavigationPolicy.Home, Prefix + "media/" + existing).AbsoluteUri;
        }
    }

    private Task<string> CookiesAsync(Uri endpoint, CancellationToken token)
    {
        var reply = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!dispatcher.TryEnqueue(async () =>
        {
            try
            {
                token.ThrowIfCancellationRequested();
                if (core is not { } current || !NavigationPolicy.IsTrusted(current.Source) || !NavigationPolicy.IsTrusted(endpoint.AbsoluteUri))
                    throw new OperationCanceledException();
                var cookies = await current.CookieManager.GetCookiesAsync(endpoint.AbsoluteUri);
                token.ThrowIfCancellationRequested();
                reply.TrySetResult(string.Join("; ", cookies.Select(cookie => $"{cookie.Name}={cookie.Value}")));
            }
            catch (Exception e) { reply.TrySetException(e); }
        })) reply.TrySetCanceled();
        return reply.Task.WaitAsync(token);
    }

    private async void MessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (sender != core || !NavigationPolicy.IsTrusted(args.Source) || !NavigationPolicy.IsTrusted(sender.Source)) return;
        var raw = args.WebMessageAsJson;
        if (raw.Length > 16384) return;
        var token = document.Token;
        string? id = null;
        bool acquired = false;
        try
        {
            using var json = JsonDocument.Parse(raw);
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("type", out var type) ||
                type.ValueKind != JsonValueKind.String || type.GetString() != "offline-request" ||
                !root.TryGetProperty("id", out var key) || key.ValueKind != JsonValueKind.String || !Guid.TryParseExact(key.GetString(), "D", out _)) return;
            id = key.GetString();
            acquired = calls.Wait(0);
            if (!acquired) throw new InvalidOperationException("queue_full");
            var command = root.GetProperty("command").GetString() ?? "";
            var payload = root.GetProperty("payload");
            var protocol = new OfflineProtocol(store, source.ResolveAsync, entry => IssueUrl(entry, token));
            var result = await Task.Run(() => protocol.ExecuteAsync(command, payload, token), token);
            Reply(new { type = "offline-response", id, ok = true, result });
        }
        catch (Exception ex)
        {
            if (id is not null) Reply(new { type = "offline-response", id, ok = false, error = ErrorCode(ex) });
        }
        finally { if (acquired) calls.Release(); }

        void Reply(object message)
        {
            if (token.IsCancellationRequested || core != sender || !NavigationPolicy.IsTrusted(sender.Source)) return;
            try { sender.PostWebMessageAsJson(JsonSerializer.Serialize(message, OfflineProtocol.Json)); }
            catch (System.Runtime.InteropServices.COMException) { } // The WebView closed or its renderer exited.
        }
    }

    private static string ErrorCode(Exception ex) => ex.Message switch
    {
        "unsupported_client" or "invalid_request" or "unsupported_source" or "queue_full" or "space_low"
            or "integrity_failed" or "transfer_failed" or "file_missing" or "storage_unavailable" => ex.Message,
        _ => ex switch
        {
            HttpRequestException => "transfer_failed",
            OperationCanceledException => "interrupted",
            JsonException or KeyNotFoundException or InvalidOperationException => "invalid_request",
            _ => "storage_unavailable"
        }
    };

    private async void ResourceRequested(CoreWebView2 sender, CoreWebView2WebResourceRequestedEventArgs args)
    {
        using var deferral = args.GetDeferral();
        var token = document.Token;
        OfflineResponse? response = null;
        try
        {
            var request = args.Request;
            var uri = new Uri(request.Uri);
            var method = request.Method;
            bool allowed = sender == core && NavigationPolicy.IsTrusted(uri.AbsoluteUri) && uri.Query.Length == 0
                && uri.AbsolutePath.StartsWith(Prefix, StringComparison.Ordinal);
            if (!allowed) response = Empty(403);
            else if (method is not ("GET" or "HEAD")) response = Empty(405);
            else
            {
                var name = uri.AbsolutePath[Prefix.Length..];
                if (assets.TryGetValue(name, out var asset))
                    response = new(200, asset.Mime, asset.Bytes.LongLength, null, method == "HEAD" ? null : new MemoryStream(asset.Bytes, false));
                else if (name.StartsWith("media/", StringComparison.Ordinal) && NavigationPolicy.IsTrusted(sender.Source)
                    && args.ResourceContext != CoreWebView2WebResourceContext.Document && IsSameOriginMediaRequest(request))
                {
                    string? id;
                    lock (ticketLock) tickets.TryGetValue(name[6..], out id);
                    if (id != null)
                    {
                        var range = Header(request, "Range");
                        response = await Task.Run(() =>
                        {
                            var file = store.OpenRead(id, out var mime);
                            return file is null ? Empty(404) : OfflineMedia.Read(file, mime, method, range);
                        }, token);
                    }
                }
            }
            response ??= Empty(404);
            if (token.IsCancellationRequested || sender != core) { response.Body?.Dispose(); response = Empty(403); }
            var headers = $"Content-Type: {response.Mime}\r\nContent-Length: {response.Length}\r\nCache-Control: no-store\r\nCross-Origin-Resource-Policy: same-origin\r\nX-Content-Type-Options: nosniff";
            if (uri.AbsolutePath.StartsWith(Prefix + "media/", StringComparison.Ordinal)) headers += "\r\nAccept-Ranges: bytes";
            if (response.ContentRange != null) headers += "\r\nContent-Range: " + response.ContentRange;
            if (response.Status == 405) headers += "\r\nAllow: GET, HEAD";
            if (response.Mime.StartsWith("text/html", StringComparison.Ordinal))
                headers += "\r\nContent-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
            var reason = response.Status switch { 200 => "OK", 206 => "Partial Content", 403 => "Forbidden", 405 => "Method Not Allowed", 416 => "Range Not Satisfiable", _ => "Not Found" };
            args.Response = sender.Environment.CreateWebResourceResponse(response.Body?.AsRandomAccessStream(), response.Status, reason, headers);
        }
        catch (Exception ex)
        {
            Diagnostics.Log("提供离线资源", ex);
            response?.Body?.Dispose();
            try { args.Response = sender.Environment.CreateWebResourceResponse(null, 404, "Not Found", "Cache-Control: no-store"); }
            catch (System.Runtime.InteropServices.COMException) { }
        }
        finally
        {
            try { deferral.Complete(); }
            catch (System.Runtime.InteropServices.COMException) { } // Navigation or window teardown finished first.
        }
    }

    private static bool IsSameOriginMediaRequest(CoreWebView2WebResourceRequest request)
    {
        var origin = Header(request, "Origin");
        var referer = Header(request, "Referer");
        return (origin is null || NavigationPolicy.IsTrusted(origin)) && (referer is null || NavigationPolicy.IsTrusted(referer))
            && Header(request, "Sec-Fetch-Site") is not ("cross-site" or "same-site");
    }

    private static string? Header(CoreWebView2WebResourceRequest request, string key)
        => request.Headers.Contains(key) ? request.Headers.GetHeader(key) : null;

    private static OfflineResponse Empty(int status) => new(status, "application/octet-stream", 0, null, null);

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        Detach();
        document.Dispose();
        store.Dispose();
        source.Dispose();
    }
}
