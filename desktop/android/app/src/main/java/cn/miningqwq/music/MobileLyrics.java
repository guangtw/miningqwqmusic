package cn.miningqwq.music;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Lyrics floating over other apps, attached to the existing transport and its owning Activity.
 * Two windows: the lyric, which is only text and can be dragged anywhere on it, and a control card
 * that a tap opens beside it. The lyric keeps its place and size while the card comes and goes.
 */
final class MobileLyrics {
    static final int OVERLAY_PERMISSION = 46;
    private static final int PANEL_WIDTH = 344, PANEL_HEIGHT = 128;
    private static final int WINDOW_FLAGS = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
            | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED;
    private final MainActivity owner;
    private final WindowManager windows;
    private final DisplayManager displays;
    private final SharedPreferences prefs;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Surface lyric, panel;
    private JSONObject track;
    private long measured;
    private boolean foreground, open, intro, above;
    private String permissionError = "";
    // Screen bounds the windows may occupy. Read from the display: a stopped Activity is not told about rotation.
    private int screenWidth, screenHeight, top, bottom;
    private int startX, startY;
    private float touchX, touchY;
    private boolean dragging, snapped, tapCloses;
    private long panelClosed;
    private final Runnable closePanel = this::closePanel;
    private final Runnable hidePanel = this::hidePanel;
    private final DisplayManager.DisplayListener rotation = new DisplayManager.DisplayListener() {
        @Override public void onDisplayAdded(int id) {}
        @Override public void onDisplayRemoved(int id) {}
        @Override public void onDisplayChanged(int id) { if (id == Display.DEFAULT_DISPLAY) layoutChanged(); }
    };

    /** One WebView in its own overlay window. */
    private final class Surface {
        final WebView view;
        final WindowManager.LayoutParams params;
        boolean ready;
        @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"}) Surface(String page, String title) {
            params = new WindowManager.LayoutParams(0, 0, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, WINDOW_FLAGS, PixelFormat.TRANSLUCENT);
            params.setTitle(title);
            params.gravity = Gravity.TOP | Gravity.LEFT;
            // Window coordinates are display coordinates on every version, with or without visible system bars.
            if (Build.VERSION.SDK_INT >= 30) {
                params.setFitInsetsTypes(0);
                params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
            } else if (Build.VERSION.SDK_INT >= 28) {
                params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            }
            view = new WebView(owner);
            view.setBackgroundColor(Color.TRANSPARENT);
            view.setOverScrollMode(View.OVER_SCROLL_NEVER);
            view.getSettings().setJavaScriptEnabled(true);
            view.getSettings().setAllowContentAccess(false);
            view.getSettings().setBlockNetworkLoads(true);
            // The window is sized from the lyric size chosen on the card, so the system font scale must not stretch it.
            view.getSettings().setTextZoom(100);
            view.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView web, android.webkit.WebResourceRequest request) { return true; }
            });
            view.addJavascriptInterface(new Controls(this), "lyricWindow");
            view.loadUrl("file:///android_asset/lyric-window.html" + page);
        }
        boolean attach() {
            if (view.isAttachedToWindow()) return true;
            try { windows.addView(view, params); return true; }
            catch (WindowManager.BadTokenException | SecurityException | IllegalStateException denied) { return false; }
        }
        void update() { if (view.isAttachedToWindow()) windows.updateViewLayout(view, params); }
        void detach() { if (view.isAttachedToWindow()) windows.removeViewImmediate(view); }
        void destroy() {
            detach();
            view.removeJavascriptInterface("lyricWindow");
            view.destroy();
        }
    }

    MobileLyrics(MainActivity owner) {
        this.owner = owner;
        windows = owner.getSystemService(WindowManager.class);
        displays = owner.getApplicationContext().getSystemService(DisplayManager.class);
        prefs = owner.getSharedPreferences("mobile-playback", 0);
    }
    private boolean flag(String name) { return prefs.getBoolean(name, false); }
    private boolean enabled() { return flag("lyrics") && Settings.canDrawOverlays(owner); }
    boolean usesDecoder() { return flag("mix") || enabled(); }
    private int size() { return LyricPlacement.clamp(prefs.getInt("size", 2), 0, LyricPlacement.SIZES.length - 1); }
    private boolean twoLines() { return prefs.getBoolean("two", true); }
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
    /** The lyric button beside the system media controls: unlocks first, otherwise shows or hides the lyric. */
    void notificationAction() {
        if (!Settings.canDrawOverlays(owner)) return;
        if (enabled() && flag("locked")) {
            option("locked", false);
            say("歌词已解锁，按住可拖动");
        } else {
            boolean show = !flag("lyrics");
            option("lyrics", show);
            say(!show ? "桌面歌词已关闭" : foreground ? "桌面歌词已打开，切到其他应用时显示" : "桌面歌词已打开");
        }
    }
    /** "" until the overlay permission exists, then "off", "on" or "locked". */
    String notificationState() {
        if (!Settings.canDrawOverlays(owner)) return "";
        return !flag("lyrics") ? "off" : flag("locked") ? "locked" : "on";
    }
    private void say(String text) { Toast.makeText(owner.getApplicationContext(), text, Toast.LENGTH_SHORT).show(); }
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
        owner.lyricControlChanged();
        try {
            boolean restricted = Build.VERSION.SDK_INT >= 28 &&
                    owner.getSystemService(android.app.ActivityManager.class).isBackgroundRestricted();
            JSONObject state = new JSONObject().put("mix", flag("mix")).put("lyrics", enabled())
                    .put("locked", flag("locked")).put("supported", true).put("floating", true)
                    .put("backgroundRestricted", restricted).put("error", error);
            owner.mobileState(state);
        } catch (JSONException ignored) {}
    }

    void layoutChanged() {
        if (lyric == null) return;
        // Adaptive refresh rates report a display change too. Only a new screen size moves the windows.
        int width = screenWidth, height = screenHeight;
        measureScreen();
        if (width == screenWidth && height == screenHeight) return;
        dragging = snapped = false;
        closePanel();
        hidePanel();
        place();
        lyric.update();
    }
    private void sync() {
        if (foreground || track == null || track.optString("id").isEmpty() || !enabled()) { remove(); return; }
        if (lyric == null) {
            lyric = new Surface("", "唱片行桌面歌词");
            lyric.view.setOnTouchListener(this::touchLyric);
            place();
            if (!lyric.attach()) { remove(); return; }
            // Loaded now and shown on the first tap, so the card opens without a wait.
            panel = new Surface("#panel", "唱片行桌面歌词控制");
            panel.view.setOnTouchListener(this::touchPanel);
            displays.registerDisplayListener(rotation, handler);
            if (!flag("introduced") && !flag("locked")) {
                prefs.edit().putBoolean("introduced", true).apply();
                intro = true;
                openPanel();
            }
        } else if (place()) lyric.update();
        draw();
    }

    private void measureScreen() {
        DisplayMetrics metrics = new DisplayMetrics();
        displays.getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(metrics);
        screenWidth = metrics.widthPixels;
        screenHeight = metrics.heightPixels;
        // The status bar and the home gesture take touches first. A lyric parked under them could not be dragged back.
        int bar = owner.getResources().getIdentifier("status_bar_height", "dimen", "android");
        top = bar == 0 ? dp(24) : owner.getResources().getDimensionPixelSize(bar);
        bottom = screenHeight - dp(28);
    }
    private String orientation() { return screenWidth > screenHeight ? "land." : ""; }
    /** Applies the saved place, size and lock to the lyric window. Returns whether the window has to be updated. */
    private boolean place() {
        measureScreen();
        boolean landscape = screenWidth > screenHeight;
        WindowManager.LayoutParams params = lyric.params;
        int width = Math.min(dp(landscape ? 520 : 440), screenWidth);
        int height = dp(LyricPlacement.lyricHeightDp(size(), twoLines()));
        boolean locked = flag("locked");
        int flags = WINDOW_FLAGS | (locked ? WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE : 0);
        int x = params.x, y = params.y;
        if (!dragging) {
            x = prefs.getInt(orientation() + "x", (screenWidth - width) / 2);
            y = prefs.getInt(orientation() + "y", top + dp(landscape ? 12 : 72));
        }
        x = LyricPlacement.clamp(x, 0, screenWidth - width);
        y = LyricPlacement.clamp(y, top, bottom - height);
        if (params.width == width && params.height == height && params.flags == flags && params.x == x && params.y == y) return false;
        params.width = width; params.height = height; params.flags = flags; params.x = x; params.y = y;
        params.alpha = windowAlpha(locked);
        return true;
    }
    private float windowAlpha(boolean locked) {
        if (!locked) return 1f;
        // Android 12+ refuses touches that pass through a more opaque overlay.
        if (Build.VERSION.SDK_INT >= 31)
            return Math.min(0.8f, owner.getSystemService(android.hardware.input.InputManager.class).getMaximumObscuringOpacityForTouch());
        return 0.8f;
    }

    private void openPanel() {
        if (panel == null) return;
        handler.removeCallbacks(hidePanel);
        WindowManager.LayoutParams params = panel.params;
        params.flags = WINDOW_FLAGS | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
        params.width = Math.min(dp(PANEL_WIDTH), screenWidth);
        params.height = dp(PANEL_HEIGHT);
        above = LyricPlacement.opensAbove(lyric.params.y, lyric.params.height, params.height, bottom);
        params.x = LyricPlacement.panelX(lyric.params.x, lyric.params.width, params.width, screenWidth);
        params.y = LyricPlacement.panelY(lyric.params.y, lyric.params.height, params.height, top, bottom);
        if (panel.view.isAttachedToWindow()) panel.update();
        else if (!panel.attach()) return;
        panel.view.setVisibility(View.VISIBLE);
        open = true;
        keepPanel();
        draw();
    }
    private void keepPanel() {
        handler.removeCallbacks(closePanel);
        if (open) handler.postDelayed(closePanel, intro ? 9000 : 6000);
    }
    private void closePanel() {
        handler.removeCallbacks(closePanel);
        if (!open) return;
        open = intro = false;
        panelClosed = SystemClock.uptimeMillis();
        draw();
        handler.postDelayed(hidePanel, 170);
    }
    private void hidePanel() {
        handler.removeCallbacks(hidePanel);
        // Reattaching the same WebView can leave Android 12 with a stale accessibility tree.
        if (panel != null && !open) panel.view.setVisibility(View.GONE);
    }

    /** Anywhere on the lyric: a tap opens or closes the card, a drag moves it. Handled natively so it tracks the finger. */
    @SuppressLint("ClickableViewAccessibility") private boolean touchLyric(View view, MotionEvent event) {
        if (lyric == null || view != lyric.view) return true;
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                touchX = event.getRawX(); touchY = event.getRawY();
                startX = lyric.params.x; startY = lyric.params.y;
                dragging = false;
                // The card also sees this touch as "outside" and may already have closed itself.
                tapCloses = open || SystemClock.uptimeMillis() - panelClosed < 150;
                break;
            case MotionEvent.ACTION_MOVE: {
                float dx = event.getRawX() - touchX, dy = event.getRawY() - touchY;
                if (!dragging) {
                    if (Math.hypot(dx, dy) < ViewConfiguration.get(owner).getScaledTouchSlop()) break;
                    dragging = true;
                    closePanel();
                }
                int wanted = startX + Math.round(dx);
                int x = LyricPlacement.snapToCentre(wanted, lyric.params.width, screenWidth, dp(12));
                boolean settles = x != wanted;
                if (settles && !snapped) view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                snapped = settles;
                lyric.params.x = LyricPlacement.clamp(x, 0, screenWidth - lyric.params.width);
                lyric.params.y = LyricPlacement.clamp(startY + Math.round(dy), top, bottom - lyric.params.height);
                lyric.update();
                break;
            }
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                if (dragging) {
                    dragging = snapped = false;
                    prefs.edit().putInt(orientation() + "x", lyric.params.x).putInt(orientation() + "y", lyric.params.y).apply();
                } else if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                    if (tapCloses) closePanel(); else openPanel();
                }
                break;
        }
        return true;
    }
    @SuppressLint("ClickableViewAccessibility") private boolean touchPanel(View view, MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_OUTSIDE) closePanel();
        else keepPanel();
        return !open;
    }

    private void draw() {
        if (track == null || lyric == null) return;
        try {
            long elapsed = "playing".equals(track.optString("status")) ? SystemClock.elapsedRealtime() - measured : 0;
            JSONObject style = new JSONObject().put("size", size()).put("ink", LyricPlacement.clamp(prefs.getInt("ink", 0), 0, 4))
                    .put("two", twoLines()).put("plate", flag("plate"));
            JSONObject frame = new JSONObject().put("line", track.optJSONObject("line")).put("following", track.optJSONArray("following"))
                    .put("title", track.optString("title")).put("artist", track.optString("artist"))
                    .put("status", track.optString("status")).put("position", track.optLong("position") + elapsed)
                    .put("locked", flag("locked")).put("open", open).put("intro", intro).put("above", above).put("style", style);
            String script = "window.updateLyric(" + frame + ")";
            if (lyric.ready) lyric.view.evaluateJavascript(script, null);
            if (panel != null && panel.ready) panel.view.evaluateJavascript(script, null);
        } catch (JSONException ignored) {}
    }

    private final class Controls {
        private final Surface source;
        Controls(Surface source) { this.source = source; }
        @JavascriptInterface public void command(String action, int value) {
            handler.post(() -> {
                if (source != lyric && source != panel) return;
                if ("ready".equals(action)) { source.ready = true; draw(); return; }
                keepPanel();
                switch (action) {
                    case "toggle": if (open) closePanel(); else openPanel(); break; // TalkBack's double tap
                    case "size": style("size", LyricPlacement.clamp(value, 0, LyricPlacement.SIZES.length - 1)); break;
                    case "ink": style("ink", LyricPlacement.clamp(value, 0, 4)); break;
                    case "two": case "plate": prefs.edit().putBoolean(action, value != 0).apply(); restyle(); break;
                    // The card stays up to say what happened and to offer the way back.
                    case "lock": intro = false; option("locked", true); break;
                    case "unlock": option("locked", false); break;
                    case "app": openApp(); break;
                    case "close":
                        option("lyrics", false);
                        say("桌面歌词已关闭，可在通知栏重新打开");
                        break;
                    case "previous": case "next": case "play": case "pause": owner.mobileTransport(action); break;
                }
            });
        }
    }
    private void style(String name, int value) { prefs.edit().putInt(name, value).apply(); restyle(); }
    /** A bigger lyric needs a taller window, and the open card has to make room for it. */
    private void restyle() { sync(); if (open) openPanel(); }
    private void openApp() {
        closePanel();
        try {
            owner.startActivity(new Intent(owner, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
        } catch (android.content.ActivityNotFoundException | SecurityException ignored) {}
    }

    void remove() {
        handler.removeCallbacks(closePanel);
        handler.removeCallbacks(hidePanel);
        open = intro = dragging = false;
        if (lyric == null) return;
        displays.unregisterDisplayListener(rotation);
        Surface oldLyric = lyric, oldPanel = panel;
        lyric = panel = null;
        oldLyric.destroy();
        if (oldPanel != null) oldPanel.destroy();
    }
}
