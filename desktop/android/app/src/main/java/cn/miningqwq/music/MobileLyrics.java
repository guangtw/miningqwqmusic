package cn.miningqwq.music;

import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.net.Uri;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import org.json.JSONException;
import org.json.JSONObject;

/** A packaged lyric surface attached to the existing transport and its owning Activity. */
final class MobileLyrics {
    static final int OVERLAY_PERMISSION = 46;
    private final MainActivity owner;
    private final WindowManager windows;
    private final SharedPreferences prefs;
    private WindowManager.LayoutParams params;
    private WebView view;
    private JSONObject track;
    private long measured;
    private boolean foreground, ready;
    private String permissionError = "";
    private int startX, startY;
    private float touchX, touchY;
    MobileLyrics(MainActivity owner) {
        this.owner = owner;
        windows = owner.getSystemService(WindowManager.class);
        prefs = owner.getSharedPreferences("mobile-playback", 0);
    }
    private boolean flag(String name) { return prefs.getBoolean(name, false); }
    boolean usesDecoder() { return flag("mix") || (flag("lyrics") && Settings.canDrawOverlays(owner)); }
    private int dp(float value) { return Math.round(value * owner.getResources().getDisplayMetrics().density); }
    void option(String action, boolean enabled) {
        if ("appSettings".equals(action)) {
            try {
                owner.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", owner.getPackageName(), null)));
            } catch (android.content.ActivityNotFoundException | SecurityException unavailable) {
                report("请在系统设置中找到本应用，检查电池和后台运行权限。");
            }
            return;
        } else if ("lyrics".equals(action) && enabled && !Settings.canDrawOverlays(owner)) {
            Uri app = Uri.fromParts("package", owner.getPackageName(), null);
            permissionError = "";
            if (!openPermissionSettings(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, app))
                    && !openPermissionSettings(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app))) {
                permissionError = "请在系统设置中找到本应用，允许悬浮窗或显示在其他应用的上层。";
            }
        } else if ("mix".equals(action) || "lyrics".equals(action) || "locked".equals(action)) {
            prefs.edit().putBoolean(action, enabled).apply();
            if ("lyrics".equals(action)) permissionError = "";
        }
        sync();
        report(permissionError);
    }
    private boolean openPermissionSettings(Intent intent) {
        try { owner.startActivityForResult(intent, OVERLAY_PERMISSION); return true; }
        catch (android.content.ActivityNotFoundException | SecurityException unavailable) { return false; }
    }
    void permissionReturned() {
        boolean granted = Settings.canDrawOverlays(owner);
        prefs.edit().putBoolean("lyrics", granted).apply();
        permissionError = granted ? "" : "需要允许显示在其他应用的上层，才能打开桌面歌词。";
        sync();
        report(permissionError);
    }
    void foreground(boolean value) {
        foreground = value;
        sync();
        if (value) report(permissionError);
    }
    void playback(JSONObject snapshot) {
        track = snapshot;
        measured = SystemClock.elapsedRealtime();
        sync();
    }
    private void report(String error) {
        try {
            boolean restricted = android.os.Build.VERSION.SDK_INT >= 28 &&
                    owner.getSystemService(android.app.ActivityManager.class).isBackgroundRestricted();
            JSONObject state = new JSONObject().put("mix", flag("mix")).put("lyrics", flag("lyrics") && Settings.canDrawOverlays(owner))
                    .put("locked", flag("locked")).put("supported", true).put("backgroundRestricted", restricted).put("error", error);
            owner.mobileState(state);
        } catch (JSONException ignored) {}
    }
    void layoutChanged() { sync(); }
    private void sync() {
        if (foreground || track == null || track.optString("id").isEmpty() || !flag("lyrics") || !Settings.canDrawOverlays(owner)) {
            remove(); return;
        }
        boolean locked = flag("locked");
        int flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | (locked ? WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE : 0);
        int width = Math.min(dp(368), owner.getResources().getDisplayMetrics().widthPixels);
        int height = dp(locked ? 58 : 108);
        if (view == null) {
            params = new WindowManager.LayoutParams(width, height, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, flags, PixelFormat.TRANSLUCENT);
            params.alpha = windowAlpha(locked);
            params.setTitle("唱片行桌面歌词");
            params.gravity = Gravity.TOP | Gravity.LEFT;
            params.x = prefs.getInt("x", 0);
            params.y = prefs.getInt("y", dp(100));
            clampPosition();
            view = new WebView(owner);
            view.setBackgroundColor(Color.TRANSPARENT);
            view.getSettings().setJavaScriptEnabled(true);
            view.getSettings().setAllowContentAccess(false);
            view.getSettings().setBlockNetworkLoads(true);
            view.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView web, android.webkit.WebResourceRequest request) { return true; }
            });
            view.addJavascriptInterface(new Controls(view), "lyricWindow");
            try { windows.addView(view, params); }
            catch (WindowManager.BadTokenException | SecurityException e) { remove(); return; }
            view.loadUrl("file:///android_asset/lyric-window.html");
        } else if (params.width != width || params.height != height || params.flags != flags) {
            params.alpha = windowAlpha(locked);
            params.width = width; params.height = height; params.flags = flags;
            clampPosition();
            windows.updateViewLayout(view, params);
        }
        draw();
    }
    private float windowAlpha(boolean locked) {
        if (!locked) return 1f;
        if (android.os.Build.VERSION.SDK_INT >= 31)
            return Math.min(0.8f, owner.getSystemService(android.hardware.input.InputManager.class).getMaximumObscuringOpacityForTouch());
        return 0.8f;
    }
    private void clampPosition() {
        android.util.DisplayMetrics display = owner.getResources().getDisplayMetrics();
        params.x = Math.max(0, Math.min(params.x, display.widthPixels - params.width));
        params.y = Math.max(0, Math.min(params.y, display.heightPixels - params.height));
    }
    private void draw() {
        if (!ready || track == null || view == null) return;
        try {
            long elapsed = "playing".equals(track.optString("status")) ? SystemClock.elapsedRealtime() - measured : 0;
            JSONObject frame = new JSONObject().put("line", track.optJSONObject("line")).put("nextTime", track.opt("nextTime"))
                    .put("title", track.optString("lyric", "").isEmpty() ? track.optString("title") : track.optString("lyric"))
                    .put("status", track.optString("status")).put("position", track.optLong("position") + elapsed)
                    .put("locked", flag("locked")).put("opacity", prefs.getInt("opacity", 70));
            view.evaluateJavascript("window.updateLyric(" + frame + ")", null);
        } catch (JSONException ignored) {}
    }
    private final class Controls {
        private final WebView source;
        Controls(WebView source) { this.source = source; }
        @JavascriptInterface public void command(String action, int value) {
            owner.runOnUiThread(() -> {
                if (view != source) return;
                switch (action) {
                    case "ready": ready = true; draw(); break;
                    case "opacity": prefs.edit().putInt("opacity", Math.min(100, Math.max(0, value))).apply(); draw(); break;
                    case "lock": option("locked", true); break;
                    case "close": option("lyrics", false); break;
                    case "previous": case "next": case "play": case "pause": owner.mobileTransport(action); break;
                }
            });
        }
        @JavascriptInterface public void drag(float x, float y, boolean begin) {
            owner.runOnUiThread(() -> {
                if (view != source || flag("locked")) return;
                if (begin) { touchX = x; touchY = y; startX = params.x; startY = params.y; return; }
                params.x = startX + dp(x - touchX); params.y = startY + dp(y - touchY);
                clampPosition();
                windows.updateViewLayout(view, params);
                prefs.edit().putInt("x", params.x).putInt("y", params.y).apply();
            });
        }
    }
    void remove() {
        ready = false;
        if (view == null) return;
        if (view.isAttachedToWindow()) windows.removeViewImmediate(view);
        view.removeJavascriptInterface("lyricWindow");
        view.destroy();
        view = null;
    }
}
