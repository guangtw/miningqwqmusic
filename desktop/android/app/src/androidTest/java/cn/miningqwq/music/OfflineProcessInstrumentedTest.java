package cn.miningqwq.music;

import android.app.DownloadManager;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.WebView;

import androidx.test.platform.app.InstrumentationRegistry;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;
import org.junit.Assume;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

/** Run seed and verify in separate instrumentation invocations with an intervening host force-stop. */
public class OfflineProcessInstrumentedTest extends OfflineWebViewFixture {
    @Test public void savedAudioSurvivesProcessDeathAndPlaysFromTheLauncher() throws Exception {
        String phase = InstrumentationRegistry.getArguments().getString("offlineProcessPhase");
        Assume.assumeTrue("Explicit offlineProcessPhase required", phase != null);
        assertTrue("Choose seed or verify", "seed".equals(phase) || "verify".equals(phase));
        useOfflineEmulator();
        SharedPreferences marker = context.getSharedPreferences("qa-offline-process-marker", Context.MODE_PRIVATE);
        SharedPreferences index = context.getSharedPreferences("offline-audio-v1", Context.MODE_PRIVATE);
        boolean seed = "seed".equals(phase);
        String id;
        int oldPid;
        if (seed) {
            assertTrue("Use an empty test installation", index.getAll().isEmpty() && marker.getAll().isEmpty());
            id = UUID.randomUUID().toString();
            oldPid = Process.myPid();
        } else {
            String saved = marker.getString("id", null);
            assertNotNull("Run seed before verify", saved);
            id = UUID.fromString(saved).toString();
            oldPid = marker.getInt("pid", -1);
            assertTrue("Missing first-process PID", oldPid > 0);
        }
        boolean preserveForNextProcess = false;
        long job = 0;
        try {
            if (seed) {
                job = registerCompletedTransfer(transferFile(id));
                JSONObject pending = row(id, "download", "queued").put("job", job);
                assertTrue(index.edit().putString("entry:" + id, pending.toString()).commit());
            } else {
                assertNotEquals("The host must stop the first process before verify", oldPid, Process.myPid());
            }
            launch();
            assertEquals(1, request("capabilities").getInt("version"));
            JSONArray entries = request("list").getJSONArray("entries");
            assertEquals(1, entries.length());
            assertEquals("ready", findRow(entries, id).getString("status"));
            assertArrayEquals(wav, Files.readAllBytes(new File(library, id + ".audio").toPath()));
            if (seed) {
                assertTrue(marker.edit().putString("id", id).putInt("pid", oldPid).commit());
                preserveForNextProcess = true;
            } else {
                play(id);
                seekAndResume();
            }
            Log.i("OfflineProcessQA", "phase=" + phase + " seedPid=" + oldPid + " currentPid=" + Process.myPid());
        } finally {
            closeActivity();
            if (job > 0) context.getSystemService(DownloadManager.class).remove(job);
            if (!preserveForNextProcess) {
                assertTrue(index.edit().remove("entry:" + id).commit());
                Files.deleteIfExists(new File(library, id + ".audio").toPath());
                Files.deleteIfExists(new File(library, id + ".part").toPath());
                Files.deleteIfExists(transferFile(id).toPath());
                assertTrue(marker.edit().remove("id").remove("pid").commit());
            }
        }
    }
}

abstract class OfflineWebViewFixture {
    static final int RATE = 8000;
    static final int SECONDS = 8;
    static final String TRACK = "907001";
    Instrumentation instrumentation;
    Context context;
    MainActivity activity;
    WebView web;
    File library;
    byte[] wav;

    void useOfflineEmulator() {
        instrumentation = InstrumentationRegistry.getInstrumentation();
        context = instrumentation.getTargetContext();
        assertTrue("Use a dedicated Android SDK emulator", "ranchu".equals(Build.HARDWARE)
                || "goldfish".equals(Build.HARDWARE));
        requireOffline();
        library = new File(context.getFilesDir(), "offline-audio-v1");
        assertTrue(library.isDirectory() || library.mkdirs());
        wav = tone();
    }

    File transferFile(String id) {
        File directory = context.getExternalFilesDir("offline-transfers");
        assertNotNull(directory);
        return new File(directory, id + ".part");
    }

    @SuppressWarnings("deprecation")
    long registerCompletedTransfer(File transfer) throws Exception {
        // Register bytes that are already local so the production re-import runs without a CDN.
        Files.write(transfer.toPath(), wav);
        long job = context.getSystemService(DownloadManager.class).addCompletedDownload("QA tone", "Synthetic offline fixture", false,
                "audio/wav", transfer.getAbsolutePath(), wav.length, true);
        assertTrue("DownloadManager did not register the synthetic file", job > 0);
        return job;
    }

    void requireOffline() {
        assertNull("Disconnect all AVD networks before launching the fixture",
                context.getSystemService(ConnectivityManager.class).getActiveNetwork());
    }

    JSONObject row(String id, String kind, String status) throws Exception {
        String md5 = hex(MessageDigest.getInstance("MD5").digest(wav));
        long now = System.currentTimeMillis();
        return new JSONObject().put("id", id).put("trackId", TRACK).put("kind", kind).put("status", status)
                .put("name", "Offline QA tone").put("artist", "Synthetic").put("durationMs", SECONDS * 1000)
                .put("quality", "lossless").put("level", "standard").put("mime", "audio/wav")
                .put("bytes", wav.length).put("writtenBytes", "ready".equals(status) ? wav.length : 0)
                .put("md5", md5).put("createdAt", now).put("lastUsedAt", now);
    }

    static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder();
        for (byte b : bytes) text.append(String.format(Locale.ROOT, "%02x", b & 255));
        return text.toString();
    }

    static byte[] tone() {
        int samples = RATE * SECONDS;
        ByteBuffer pcm = ByteBuffer.allocate(44 + samples).order(ByteOrder.LITTLE_ENDIAN);
        pcm.putInt(0x46464952).putInt(36 + samples).putInt(0x45564157).putInt(0x20746d66)
                .putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE)
                .putShort((short) 1).putShort((short) 8).putInt(0x61746164).putInt(samples);
        for (int i = 0; i < samples; i++) pcm.put((byte) (128 + 16 * Math.sin(2 * Math.PI * 330 * i / RATE)));
        return pcm.array();
    }

    void launch() throws Exception {
        requireOffline();
        Intent intent = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        assertNotNull("APK launcher intent", intent);
        activity = (MainActivity) instrumentation.startActivitySync(intent);
        instrumentation.runOnMainSync(() -> web = activity.getWebViewForTests());
        await("location.pathname === '/__android/offline' && !!window.MiningOffline && MiningOffline.version === 1");
    }

    static JSONObject findRow(JSONArray entries, String id) throws Exception {
        for (int i = 0; i < entries.length(); i++) {
            JSONObject row = entries.getJSONObject(i);
            if (id.equals(row.getString("id"))) return row;
        }
        throw new AssertionError("Missing fixture entry " + id);
    }

    JSONObject request(String command) throws Exception {
        return result("MiningOffline.request(" + JSONObject.quote(command) + ")");
    }

    JSONObject request(String command, JSONObject payload) throws Exception {
        return result("MiningOffline.request(" + JSONObject.quote(command) + "," + payload + ")");
    }

    JSONObject result(String promise) throws Exception {
        js("window.__qaResult=null;Promise.resolve(" + promise + ").then(value=>window.__qaResult={value},"
                + "error=>window.__qaResult={error:String(error)});void 0");
        await("window.__qaResult != null");
        JSONObject envelope = new JSONObject((String) new JSONTokener(js("JSON.stringify(window.__qaResult)")).nextValue());
        if (envelope.has("error")) {
            fail(envelope.optString("error") + "; " + pageState() + "; Chromium: " + chromiumConsole());
        }
        return envelope.getJSONObject("value");
    }

    private String chromiumConsole() {
        StringBuilder relevant = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(new ParcelFileDescriptor.AutoCloseInputStream(
                instrumentation.getUiAutomation().executeShellCommand("logcat -d -t 600 -s chromium")), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String lower = line.toLowerCase(Locale.ROOT);
                if (lower.contains("console") || lower.contains("cors") || lower.contains("content security policy")) {
                    relevant.append(line, 0, Math.min(line.length(), 600)).append('\n');
                    if (relevant.length() > 2200) relevant.delete(0, relevant.length() - 2200);
                }
            }
        } catch (Exception unavailable) { return unavailable.toString(); }
        return relevant.length() > 0 ? relevant.toString() : "(none)";

    }

    private static final long JS_WAIT_MS = 45_000;
    private static final long CONDITION_WAIT_MS = 90_000;

    void await(String condition) throws Exception {
        long until = SystemClock.elapsedRealtime() + CONDITION_WAIT_MS;
        String last = null;
        while (SystemClock.elapsedRealtime() < until) {
            long left = Math.max(1, until - SystemClock.elapsedRealtime());
            last = evaluate(condition, Math.min(JS_WAIT_MS, left));
            if ("true".equals(last)) return;
            SystemClock.sleep(100);
        }
        fail("Waiting for " + condition + "; last callback=" + last + "; " + pageState());
    }

    String js(String expression) throws Exception {
        String value = evaluate(expression, JS_WAIT_MS);
        if (value == null) fail("WebView JavaScript callback timed out; " + pageState());
        return value;
    }

    private String evaluate(String expression, long waitMs) throws Exception {
        AtomicReference<String> value = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        instrumentation.runOnMainSync(() -> web.evaluateJavascript(expression, result -> {
            value.set(result);
            done.countDown();
        }));
        return done.await(waitMs, TimeUnit.MILLISECONDS) ? value.get() : null;
    }

    private String pageState() throws Exception {
        AtomicReference<String> nativeState = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> nativeState.set("url=" + web.getUrl() + ", title=" + web.getTitle()
                + ", progress=" + web.getProgress() + ", listener="
                + WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) + ", docStart="
                + WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)));
        String signals = evaluate("JSON.stringify({path:location.pathname,ready:document.readyState,"
                + "native:!!window.MiningAndroid,bridge:window.MiningOffline?.version,"
                + "library:document.querySelector('#library')?.hidden,"
                + "media:document.querySelector('#player')?.error?.code})", 3000);
        return nativeState.get() + ", renderer=" + signals;
    }

    void closeActivity() throws Exception {
        if (activity == null) return;
        NativeOfflineAudio engine = activity.offlineAudio();
        instrumentation.runOnMainSync(activity::finish);
        instrumentation.waitForIdleSync();
        activity = null;
        // Reconciliation and final ready-row writes use the native serial executor. Drain
        // them before the test deletes its own files/preferences from this thread.
        engine.stopObserving();
        CountDownLatch drained = new CountDownLatch(1);
        engine.dispatch(new JSONObject().put("type", "offline-capabilities"), (data, error) -> drained.countDown());
        assertTrue("Native library did not finish its pending writes", drained.await(90, TimeUnit.SECONDS));
    }

    void play(String id) throws Exception {
        String playButton = "document.querySelector('[data-entry-id=\"" + id + "\"] [data-action=play]')";
        await("!!" + playButton);
        js(playButton + ".click()");
        String player = "document.querySelector('#player')";
        await(player + ".currentTime > 0.05 && !" + player + ".paused");
        String url = NavigationPolicy.ORIGIN + NativeOfflineAudio.MEDIA_PATH + id;
        assertEquals("true", js(player + ".currentSrc === " + JSONObject.quote(url)));
    }

    void seekAndResume() throws Exception {
        String player = "document.querySelector('#player')";
        String slider = "document.querySelector('#seek')";
        js(player + ".pause();" + slider + ".dispatchEvent(new KeyboardEvent('keydown',{key:'Home'}))");
        await("!" + player + ".seeking && " + player + ".currentTime < 0.05");
        js("window.__qaSeeked=false;" + player + ".addEventListener('seeked',()=>window.__qaSeeked=true,{once:true});"
                + slider + ".dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}))");
        await("window.__qaSeeked && Math.abs(" + player + ".currentTime - 5) < 0.1");
        js("void " + player + ".play()");
        await(player + ".currentTime > 5.05");
        js(player + ".pause()");
    }
}
