package cn.miningqwq.music;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import androidx.webkit.JavaScriptReplyProxy;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;

final class ClientUpdater {
    static final int SOURCE_SETTINGS = 601;
    private final Activity activity;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private JavaScriptReplyProxy page;
    private volatile boolean cancelled, closed;
    private String phase = "idle", version = "", verifiedHash;
    private int percent;
    private boolean busy;

    ClientUpdater(Activity activity) { this.activity = activity; }

    void command(JSONObject command, JavaScriptReplyProxy reply) {
        page = reply;
        String expected = command.optString("version");
        switch (command.optString("action")) {
            case "status": report(); break;
            case "cancel": if ("downloading".equals(phase) || "verifying".equals(phase)) cancelled = true; break;
            case "download":
                if (!busy && newer(expected, BuildConfig.VERSION_NAME)) {
                    version = expected;
                    verifiedHash = null;
                    cancelled = false;
                    busy = true;
                    state("downloading", 0);
                    worker.execute(() -> download(expected));
                }
                break;
            case "install": if (!busy && expected.equals(version) && "ready".equals(phase)) install(); break;
        }
    }

    static boolean newer(String offered, String installed) {
        if (!offered.matches("[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}")) return false;
        String[] a = offered.split("\\."), b = installed.split("\\.");
        if (b.length != 3) return false;
        for (int i = 0; i < 3; i++) {
            int diff = Integer.parseInt(a[i]) - Integer.parseInt(b[i]);
            if (diff != 0) return diff > 0;
        }
        return false;
    }

    private void report() {
        if (page == null || closed) return;
        try { page.postMessage(new JSONObject().put("type", "client-update-state").put("phase", phase)
                .put("version", version).put("percent", percent).toString()); }
        catch (Exception ignored) { page = null; }
    }
    private void state(String next, int progress) { phase = next; percent = progress; report(); }
    void detach() { page = null; }
    void close() { closed = cancelled = true; detach(); worker.shutdownNow(); }
    private void check() throws IOException { if (cancelled || closed) throw new InterruptedIOException(); }
    private File directory() { return new File(activity.getCacheDir(), "client-update"); }
    private File apk() { return new File(directory(), "update.apk"); }
    private HttpsURLConnection open(String path) throws IOException {
        HttpsURLConnection conn = (HttpsURLConnection)new URL(NavigationPolicy.ORIGIN + path).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        conn.setConnectTimeout(12000);
        conn.setReadTimeout(25000);
        return conn;
    }
    private JSONObject metadata() throws Exception {
        HttpsURLConnection conn = open("/api/downloads/android/latest");
        try {
            if (conn.getResponseCode() != 200) throw new IOException();
            try (InputStream input = conn.getInputStream(); ByteArrayOutputStream body = new ByteArrayOutputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = input.read(buf)) != -1) {
                    if (body.size() + n > 65536) throw new IOException();
                    body.write(buf, 0, n);
                }
                return new JSONObject(new String(body.toByteArray(), StandardCharsets.UTF_8)).getJSONObject("data");
            }
        } finally { conn.disconnect(); }
    }
    private String hash(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = input.read(buf)) != -1) { check(); digest.update(buf, 0, n); }
        }
        StringBuilder result = new StringBuilder();
        for (byte b : digest.digest()) result.append(String.format(Locale.ROOT, "%02x", b));
        return result.toString();
    }
    @SuppressWarnings("deprecation")
    private boolean signedUpgrade(File file, String expected) throws PackageManager.NameNotFoundException {
        PackageManager pm = activity.getPackageManager();
        PackageInfo candidate = pm.getPackageArchiveInfo(file.getPath(), PackageManager.GET_SIGNATURES);
        PackageInfo current = pm.getPackageInfo(activity.getPackageName(), PackageManager.GET_SIGNATURES);
        return candidate != null && current.packageName.equals(candidate.packageName) && expected.equals(candidate.versionName)
                && candidate.versionCode > current.versionCode && current.signatures != null && current.signatures.length > 0
                && Arrays.equals(current.signatures, candidate.signatures);
    }
    private void download(String expected) {
        File partial = new File(directory(), "update.part");
        try {
            JSONObject release = metadata();
            JSONObject asset = release.getJSONArray("artifacts").getJSONObject(0);
            String name = "MiningQwQMusic-android-v" + expected + ".apk", path = "/downloads/clients/" + name;
            long size = asset.getLong("size");
            String digest = asset.getString("sha256");
            if (!"android".equals(release.getString("platform")) || !expected.equals(release.getString("version"))
                    || !"apk".equals(asset.getString("variant")) || !name.equals(asset.getString("fileName"))
                    || !path.equals(asset.getString("url")) || !digest.matches("[0-9a-f]{64}") || size <= 0 || size > 256L*1024*1024)
                throw new IOException();
            if (!directory().isDirectory() && !directory().mkdirs()) throw new IOException();
            File output = apk();
            if (!output.isFile() || output.length() != size || !digest.equals(hash(output))) {
                HttpsURLConnection conn = open(path);
                try {
                    if (conn.getResponseCode() != 200) throw new IOException();
                    try (InputStream input = conn.getInputStream(); OutputStream out = new FileOutputStream(partial)) {
                        byte[] buf = new byte[65536];
                        long total = 0;
                        int n, last = -1;
                        while ((n = input.read(buf)) != -1) {
                            check();
                            total += n;
                            if (total > size) throw new IOException();
                            out.write(buf, 0, n);
                            int value = (int)(100 * total / size);
                            if (value != last) { last = value; main.post(() -> state("downloading", value)); }
                        }
                        if (total != size) throw new IOException();
                    }
                } finally { conn.disconnect(); }
                main.post(() -> state("verifying", 100));
                if (!digest.equals(hash(partial)) || !partial.renameTo(output)) throw new IOException();
            }
            if (!signedUpgrade(output, expected)) throw new IOException();
            main.post(() -> { busy = false; verifiedHash = digest; state(cancelled ? "idle" : "ready", 100); });
        } catch (Exception error) {
            main.post(() -> { busy = false; state(cancelled ? "idle" : "error", 0); });
        } finally { if (partial.exists()) partial.delete(); }
    }
    void returnedFromSettings() {
        if ("permission".equals(phase)) {
            state("ready", 100);
            if (activity.getPackageManager().canRequestPackageInstalls()) install();
        }
    }
    private void install() {
        try {
            if (!activity.getPackageManager().canRequestPackageInstalls()) {
                state("permission", 100);
                activity.startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName())), SOURCE_SETTINGS);
                return;
            }
        } catch (RuntimeException unavailable) { state("error", 0); return; }
        busy = true;
        state("verifying", 100);
        worker.execute(() -> {
            try {
                if (!verifiedHash.equals(hash(apk())) || !signedUpgrade(apk(), version)) throw new IOException();
                main.post(() -> {
                    busy = false;
                    if (closed || cancelled) { state("idle", 0); return; }
                    try {
                        Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".updates", apk());
                        Intent intent = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        activity.startActivity(intent);
                        state("ready", 100); // 用户可以在系统安装器取消，再点安装。
                    } catch (RuntimeException unavailable) { state("error", 0); }
                });
            } catch (Exception error) { main.post(() -> { busy = false; state(cancelled ? "idle" : "error", 0); }); }
        });
    }
}
