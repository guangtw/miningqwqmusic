package cn.miningqwq.music;

import android.content.res.AssetManager;
import android.net.http.SslError;
import android.webkit.ClientCertRequest;
import android.webkit.HttpAuthHandler;
import android.webkit.SafeBrowsingResponse;
import android.webkit.ServiceWorkerClient;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.IOException;
import java.util.Collections;

final class ShellWebViewClient extends WebViewClient {
    private final MainActivity activity;

    ShellWebViewClient(MainActivity activity) { this.activity = activity; }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        // Reject redirects and iframe attempts to launch intent://, external apps or external sites.
        return !NavigationPolicy.isTrusted(request.getUrl().toString());
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
        return !NavigationPolicy.isTrusted(url);
    }

    @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
        activity.navigationStarted(url);
    }

    @Override public void onPageCommitVisible(WebView view, String url) {
        if (NavigationPolicy.isTrusted(url)) activity.pageReady();
    }

    @Override public void onPageFinished(WebView view, String url) {
        activity.navigationFinished(url);
    }

    @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        if (!request.isForMainFrame()) return;
        int code = error.getErrorCode();
        if ((code == ERROR_HOST_LOOKUP || code == ERROR_CONNECT || code == ERROR_TIMEOUT || code == ERROR_IO)
                && NavigationPolicy.isTrusted(request.getUrl().toString())
                && !NativeOfflineAudio.SHELL_PATH.equals(request.getUrl().getPath())) {
            activity.openOfflineShell();
            return;
        }
        activity.pageFailed();
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        return serveLocal(request, activity.getAssets(), activity.offlineAudio());
    }

    private static WebResourceResponse serveLocal(WebResourceRequest request, AssetManager assets,
                                                 NativeOfflineAudio offline) {
        String url = request.getUrl().toString();
        if (!NavigationPolicy.isTrusted(url)) return null;
        if ("GET".equals(request.getMethod()) && (NavigationPolicy.ORIGIN + NativeOfflineAudio.SHELL_PATH).equals(url)) {
            try {
                return new WebResourceResponse("text/html", "UTF-8", 200, "OK",
                        Collections.singletonMap("Cache-Control", "no-store"), assets.open("android-offline.html"));
            } catch (IOException unavailable) {
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(), null);
            }
        }
        return offline == null ? null : offline.serveAudio(request);
    }

    // The site's worker calls fetch() for navigations before applying its generic PWA fallback.
    // Its subrequest does not carry a reliable main-frame flag. Only the exact, public APK
    // document is returned; the message bridge still separately requires a trusted main frame.
    static final class OfflineWorker extends ServiceWorkerClient {
        private final AssetManager assets;
        private final NativeOfflineAudio offline;

        OfflineWorker(AssetManager assets, NativeOfflineAudio offline) {
            this.assets = assets;
            this.offline = offline;
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
            return serveLocal(request, assets, offline);
        }
    }

    @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
        if (request.isForMainFrame() && response.getStatusCode() >= 400) activity.pageFailed();
    }

    @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
        handler.cancel();
        if (error.getUrl() != null && error.getUrl().equals(view.getUrl())) activity.pageFailed();
    }

    @Override public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler, String host, String realm) {
        handler.cancel();
    }

    @Override public void onReceivedClientCertRequest(WebView view, ClientCertRequest request) { request.cancel(); }

    @android.annotation.TargetApi(27)
    @Override public void onSafeBrowsingHit(WebView view, WebResourceRequest request, int threatType,
                                          SafeBrowsingResponse response) {
        response.backToSafety(false);
        if (request.isForMainFrame()) activity.pageFailed();
    }
}
