package cn.miningqwq.music;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.ComponentName;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.ServiceWorkerController;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

public final class MainActivity extends Activity {
    private static final int FILE_REQUEST = 42;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView webView;
    private ClientUpdater updater;
    private FrameLayout root;
    private String shellScript;
    private boolean failed;
    private boolean destroyed;
    private ValueCallback<Uri[]> fileCallback;
    private ConnectivityManager connectivity;
    private boolean validatedNetwork;
    private boolean offlinePage;
    private boolean offlinePageReady;
    private boolean reconnected;
    private final ConnectivityManager.NetworkCallback networkCallback = new ConnectivityManager.NetworkCallback() {
        @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
            handler.post(MainActivity.this::networkChanged);
        }
        @Override public void onLost(Network network) { handler.post(MainActivity.this::networkChanged); }
    };
    private final Runnable retryTask = this::retry;
    private NativeDownloads downloads;
    private NativeOfflineAudio offlineAudio;
    private PlaybackService playback;
    private MobileLyrics mobile;
    void mobileTransport(String action) { controls.send(action, 0); }
    /** Keeps the lyric button beside the system media controls in step with the floating window. */
    void lyricControlChanged() { if (playback != null && mobile != null) playback.lyricControl(mobile.notificationState()); }
    private MixedAudio mixedAudio;
    private JavaScriptReplyProxy optionsPage;
    void mobileState(JSONObject state) {
        if (!destroyed && optionsPage != null) optionsPage.postMessage("{\"type\":\"mobile-options\",\"options\":" + state + "}");
    }
    private JSONObject lastPlayback, lastArtwork;
    private boolean bound;
    private JavaScriptReplyProxy mediaPage;
    private final PlaybackService.Commands controls = new PlaybackService.Commands() {
        @Override public void send(String action, long position) {
            if (PlaybackService.LYRICS.equals(action)) { if (!destroyed) mobile.notificationAction(); return; }
            if (mediaPage != null && !destroyed) {
                mediaPage.postMessage("{\"type\":\"media-command\",\"action\":" + JSONObject.quote(action)
                        + ",\"position\":" + position + "}");
            }
        }
    };
    private final ServiceConnection playbackConnection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            playback = ((PlaybackService.LocalBinder) binder).service();
            playback.attach(controls);
            lyricControlChanged();
            if (lastPlayback != null) playback.update(lastPlayback);
            if (lastArtwork != null) playback.artwork(lastArtwork);
        }
        @Override public void onServiceDisconnected(ComponentName name) { playback = null; }
    };

    void resetPlayback() {
        if (mobile != null) mobile.playback(null);
        if (mixedAudio != null) mixedAudio.clear();
        mediaPage = null;
        optionsPage = null;
        lastPlayback = lastArtwork = null;
        if (playback != null) playback.clear();
    }

    @Override @SuppressWarnings("deprecation") public void onCreate(Bundle state) {
        super.onCreate(state);
        updater = new ClientUpdater(this);
        mobile = new MobileLyrics(this);
        mixedAudio = new MixedAudio(this);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(243, 242, 238));
        // Set this on BOTH the ancestor and the WebView before the first navigation.
        // setSavePassword/setSaveFormData alone do not disable Android/Edge autofill.
        root.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        if (Build.VERSION.SDK_INT >= 30) root.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);
        setContentView(root);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        webView = new WebView(this);
        webView.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        if (Build.VERSION.SDK_INT >= 30) webView.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);
        WebView.setWebContentsDebuggingEnabled(false);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSavePassword(false);
        settings.setSaveFormData(false);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setSafeBrowsingEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // The site resolves a signed URL asynchronously after a user taps Play.
        // WebView otherwise rejects that later play() call after the gesture expires.
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " MiningQwQMusicAndroid/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.setBackgroundColor(Color.TRANSPARENT);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setOnLongClickListener(view -> true);
        webView.setWebViewClient(new ShellWebViewClient(this));
        webView.setWebChromeClient(new ShellChromeClient(this));
        downloads = new NativeDownloads(this);
        offlineAudio = new NativeOfflineAudio(this);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)) {
            ServiceWorkerController.getInstance().setServiceWorkerClient(new ShellWebViewClient.OfflineWorker(getApplicationContext().getAssets(), offlineAudio));
        }
        webView.setDownloadListener((url, agent, disposition, mime, length) -> downloads.downloadUrl(url, agent, disposition, mime));
        root.addView(webView, new FrameLayout.LayoutParams(-1, -1));
        try {
            shellScript = readAsset("android-shell.js").replace("/* install mixed decoder */", readAsset("mixed-audio.js")) + "\n;if(window.__miningAndroidShell && window === top && location.origin === \'https://echo.miningqwq.cn\'){" + readAsset("mobile-settings.js") + "}";
        } catch (IOException e) { throw new IllegalStateException("Missing Android shell asset", e); }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "MiningAndroid", Collections.singleton(NavigationPolicy.ORIGIN),
                    (view, message, origin, mainFrame, reply) -> {
                        if (!mainFrame || !NavigationPolicy.isTrusted(origin.toString())) return;
                        try {
                            JSONObject payload = new JSONObject(message.getData());
                            if (payload.optString("type").equals("mixed-audio")) {
                                if (mobile.usesDecoder() || "release".equals(payload.optString("action")))
                                    mixedAudio.handle(payload, reply);
                            } else if (payload.optString("type").equals("mobile-option")) {
                                optionsPage = reply;
                                mobile.option(payload.optString("action"), payload.optBoolean("enabled"));
                                if ("mix".equals(payload.optString("action"))) mixedAudio.policyChanged();
                            } else if (payload.optString("type").equals("client-update")) {
                                updater.command(payload, reply);
                            } else if (payload.optString("type").equals("native-playback-capabilities")) {
                                reply.postMessage(new JSONObject().put("ack", payload.optString("ack"))
                                        .put("ok", true).put("data", NativePlaybackCapabilities.snapshot()).toString());
                            } else if (payload.optString("type").equals("native-queue")) {
                                reply.postMessage(new JSONObject().put("ack", payload.optString("ack"))
                                        .put("ok", false).put("error", "Native transport unavailable").toString());
                            } else if (payload.optString("type").equals("persist-session")) {
                                // Refresh rotates and revokes the previous server token. Commit
                                // its replacement before the page treats the request as complete.
                                CookieManager.getInstance().flush();
                                reply.postMessage("{\"ack\":" + JSONObject.quote(payload.optString("ack")) + ",\"ok\":true}");
                            } else if (payload.optString("type").startsWith("offline-")) {
                                String ack = payload.optString("ack");
                                offlineAudio.dispatch(payload, (data, error) -> handler.post(() -> {
                                    if (destroyed) return;
                                    try {
                                        JSONObject result = new JSONObject().put("ack", ack).put("ok", error == null);
                                        if (error == null) result.put("data", data);
                                        else result.put("error", error);
                                        reply.postMessage(result.toString());
                                    } catch (JSONException | IllegalStateException ignored) {}
                                }));
                            } else if (payload.optString("type").startsWith("blob-")) {
                                downloads.transfer(payload, ok -> {
                                    if (!destroyed) reply.postMessage("{\"ack\":" + JSONObject.quote(payload.optString("ack")) + ",\"ok\":" + ok + "}");
                                });
                            } else {
                                if ("playback".equals(payload.optString("type"))) mediaPage = reply;
                                handleMessage(payload);
                            }
                        }
                        catch (JSONException | IllegalStateException ignored) { /* malformed/untrusted payload */ }
                    });
        } else {
            android.widget.Toast.makeText(this, "当前系统 WebView 缺少播放接口。请更新系统 WebView 后使用混播和桌面歌词。", android.widget.Toast.LENGTH_LONG).show();
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, shellScript, Collections.singleton(NavigationPolicy.ORIGIN));
        }
        connectivity = getSystemService(ConnectivityManager.class);
        validatedNetwork = hasValidatedNetwork();
        connectivity.registerDefaultNetworkCallback(networkCallback);
        bound = bindService(new Intent(this, PlaybackService.class), playbackConnection, BIND_AUTO_CREATE);
        if (validatedNetwork) webView.loadUrl(NavigationPolicy.HOME);
        else openOfflineShell();
    }

    private void handleMessage(JSONObject message) throws JSONException {
        switch (message.optString("type")) {
            case "navigate": {
                String url = message.optString("url");
                if (NavigationPolicy.isTrusted(url)) webView.loadUrl(url);
                break;
            }
            case "download":
                downloads.downloadUrl(message.optString("url"), webView.getSettings().getUserAgentString(),
                        message.optString("name"), message.optString("mime", "audio/mpeg"));
                break;
            case "playback":
                mobile.playback(message);
                if (lastPlayback == null || !lastPlayback.optString("id").equals(message.optString("id"))) lastArtwork = null;
                lastPlayback = message;
                if (playback != null) playback.update(message);
                break;
            case "playback-art":
                if (lastPlayback != null && lastPlayback.optString("id").equals(message.optString("id"))) {
                    lastArtwork = message;
                    if (playback != null) playback.artwork(message);
                }
                break;
            case "state": updateSystemBars(message.optBoolean("dark")); break;
            default: break;
        }
    }

    @SuppressWarnings("deprecation") private void updateSystemBars(boolean dark) {
        int flags = dark ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        getWindow().getDecorView().setSystemUiVisibility(flags);
        int color = dark ? Color.rgb(23, 22, 20) : Color.rgb(243, 242, 238);
        getWindow().setStatusBarColor(color);
        getWindow().setNavigationBarColor(color);
        root.setBackgroundColor(color);
    }

    void installShellScript() {
        if (!destroyed) webView.evaluateJavascript(shellScript, null);
    }

    void pageReady() {
        if (destroyed || failed) return;
        handler.removeCallbacks(retryTask);
        webView.setVisibility(View.VISIBLE);
    }

    void pageFailed() {
        if (destroyed) return;
        failed = true;
        // Never expose Chromium's built-in net::ERR_* page. There is no second error UI.
        webView.setVisibility(View.INVISIBLE);
        handler.removeCallbacks(retryTask);
        handler.postDelayed(retryTask, 10_000);
    }

    private boolean hasValidatedNetwork() {
        NetworkCapabilities network = connectivity.getNetworkCapabilities(connectivity.getActiveNetwork());
        return network != null && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    private void networkChanged() {
        if (destroyed) return;
        boolean connected = hasValidatedNetwork();
        if (validatedNetwork == connected) return;
        validatedNetwork = connected;
        reconnected = connected && offlinePage;
        if (reconnected) deliverReconnect();
        else if (connected && failed) retry();
    }

    private void deliverReconnect() {
        if (!offlinePageReady || !reconnected || !offlinePage || destroyed) return;
        reconnected = false;
        webView.evaluateJavascript("if(location.pathname === '/__android/offline') "
                + "window.dispatchEvent(new Event('mining-offline-online'));", null);
    }

    void navigationStarted(String url) {
        updater.detach();
        resetPlayback();
        offlinePage = (NavigationPolicy.ORIGIN + NativeOfflineAudio.SHELL_PATH).equals(url);
        offlinePageReady = false;
        if (!offlinePage) reconnected = false;
    }

    void navigationFinished(String url) {
        if (destroyed || !NavigationPolicy.isTrusted(url)) return;
        installShellScript();
        if ((NavigationPolicy.ORIGIN + NativeOfflineAudio.SHELL_PATH).equals(url)) {
            offlinePageReady = true;
            deliverReconnect();
        }
    }

    void openOfflineShell() {
        if (destroyed) return;
        failed = false;
        offlinePage = true;
        offlinePageReady = false;
        handler.removeCallbacks(retryTask);
        // A real HTTPS document keeps the WebView fetch origin and media origin identical.
        // Both the WebView and its service worker serve this exact path from the APK.
        webView.loadUrl(NavigationPolicy.ORIGIN + NativeOfflineAudio.SHELL_PATH);
    }

    private String readAsset(String name) throws IOException {
        try (InputStream stream = getAssets().open(name)) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int count;
            while ((count = stream.read(chunk)) != -1) buffer.write(chunk, 0, count);
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    NativeOfflineAudio offlineAudio() { return offlineAudio; }

    private void retry() {
        if (destroyed || !failed) return;
        failed = false;
        if (hasValidatedNetwork()) webView.loadUrl(NavigationPolicy.HOME);
        else openOfflineShell();
    }

    boolean chooseFile(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        fileCallback = callback;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
        String[] accepts = params.getAcceptTypes();
        intent.setType(accepts.length == 1 && accepts[0].contains("/") ? accepts[0] : "*/*");
        if (accepts.length > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, accepts);
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE);
        try { startActivityForResult(intent, FILE_REQUEST); }
        catch (ActivityNotFoundException e) { callback.onReceiveValue(null); fileCallback = null; }
        return true;
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == ClientUpdater.SOURCE_SETTINGS) { updater.returnedFromSettings(); return; }
        if (request == MobileLyrics.OVERLAY_PERMISSION) { mobile.permissionReturned(); return; }
        if (request != FILE_REQUEST || fileCallback == null) return;
        Uri[] files = null;
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                files = new Uri[data.getClipData().getItemCount()];
                for (int i = 0; i < files.length; i++) files[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) { files = new Uri[] { data.getData() }; }
        }
        fileCallback.onReceiveValue(files);
        fileCallback = null;
    }

    @Override public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        mobile.layoutChanged();
    }

    @Override protected void onStart() {
        super.onStart();
        mobile.foreground(true);
        offlineAudio.startObserving();
    }

    @Override protected void onStop() {
        mobile.foreground(false);
        offlineAudio.stopObserving();
        super.onStop();
    }

    @Override protected void onResume() {
        super.onResume();
        networkChanged();
        if (failed) retry();
    }

    @Override protected void onPause() { super.onPause(); CookieManager.getInstance().flush(); }

    /**
     * Back asks the page first (window.__qwqBack, see src/frontend/lib/systemBack.ts): it closes the
     * topmost menu / sheet / fullscreen / now-playing layer, then steps back a page, then returns to the
     * home tab. Only when the page answers "exit" (already on home with nothing open) does the app go to
     * the background — never finish(), so playback keeps going. Pages without the hook (older site, error
     * page, anything off-origin) fall back to plain WebView history.
     */
    @Override public void onBackPressed() {
        if (failed) { historyBack(); return; }
        webView.evaluateJavascript(BACK_SCRIPT, value -> {
            if (destroyed) return;
            if ("\"handled\"".equals(value)) return;
            if ("\"exit\"".equals(value)) moveTaskToBack(true);
            else historyBack();
        });
    }

    private static final String BACK_SCRIPT =
            "(function(){try{return typeof window.__qwqBack==='function'?window.__qwqBack():'none'}catch(e){return 'none'}})()";

    private void historyBack() {
        if (webView.canGoBack() && !failed) webView.goBack();
        else moveTaskToBack(true);
    }

    @Override protected void onDestroy() {
        mobile.remove();
        mixedAudio.close();
        updater.close();
        destroyed = true;
        handler.removeCallbacksAndMessages(null);
        if (connectivity != null) connectivity.unregisterNetworkCallback(networkCallback);
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        if (playback != null) playback.detach(controls);
        if (bound) unbindService(playbackConnection);
        downloads.close();
        root.removeView(webView);
        webView.stopLoading();
        webView.destroy();
        super.onDestroy();
    }

    WebView getWebViewForTests() { return webView; }
}
