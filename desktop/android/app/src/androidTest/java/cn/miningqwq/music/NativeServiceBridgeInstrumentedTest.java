package cn.miningqwq.music;

import android.app.Instrumentation;
import android.content.Intent;
import android.content.Context;
import android.content.ComponentName;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.os.SystemClock;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.PlaybackState;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import android.webkit.CookieManager;
import android.webkit.WebView;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

/** Run on an isolated app installation: no account cookie is modified. */
public class NativeServiceBridgeInstrumentedTest {
    private Instrumentation instrumentation;
    private MainActivity activity;
    private WebView web;

    @Before public void launch() throws Exception {
        instrumentation = InstrumentationRegistry.getInstrumentation();
        Intent intent = new Intent(instrumentation.getTargetContext(), MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        activity = (MainActivity) instrumentation.startActivitySync(intent);
        instrumentation.runOnMainSync(() -> {
            web = activity.getWebViewForTests();
            web.loadDataWithBaseURL(NavigationPolicy.HOME,
                    "<!doctype html><title>native service fixture</title>", "text/html", "utf-8", null);
        });
        awaitJs("document.title === 'native service fixture' && !!window.MiningAndroid");
        js("window.__qaReplies={};MiningAndroid.onmessage=e=>{let r=JSON.parse(e.data);"
                + "if(r.ack)window.__qaReplies[r.ack]=r};true");
    }

    @After public void finish() {
        if (activity != null) instrumentation.runOnMainSync(() -> activity.finish());
    }

    private String js(String script) throws Exception {
        AtomicReference<String> result = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        instrumentation.runOnMainSync(() -> web.evaluateJavascript(script, value -> {
            result.set(value); done.countDown();
        }));
        assertTrue("JavaScript response timed out", done.await(10, TimeUnit.SECONDS));
        return result.get();
    }

    private void awaitJs(String condition) throws Exception {
        for (int i = 0; i < 200; i++) {
            if ("true".equals(js(condition))) return;
            Thread.sleep(50);
        }
        fail("Timed out: " + condition);
    }

    private JSONObject request(JSONObject payload, String ack) throws Exception {
        payload.put("type", "native-queue").put("ack", ack);
        js("MiningAndroid.postMessage(" + JSONObject.quote(payload.toString()) + ");true");
        awaitJs("!!window.__qaReplies[" + JSONObject.quote(ack) + "]");
        String encoded = js("JSON.stringify(window.__qaReplies[" + JSONObject.quote(ack) + "])");
        return new JSONObject((String) new JSONTokener(encoded).nextValue());
    }

    private JSONObject state(String ack) throws Exception {
        return request(new JSONObject().put("action", "state"), ack);
    }

    private void until(String description, BooleanSupplier condition) throws InterruptedException {
        long deadline = SystemClock.elapsedRealtime() + 15000;
        while (!condition.getAsBoolean()) {
            if (SystemClock.elapsedRealtime() >= deadline) fail(description);
            Thread.sleep(40);
        }
    }

    private File tone(int hz) throws IOException {
        final int rate = 48000, frames = rate * 6, size = frames * 4;
        ByteBuffer wave = ByteBuffer.allocate(44 + size).order(ByteOrder.LITTLE_ENDIAN);
        wave.putInt(0x46464952).putInt(36 + size).putInt(0x45564157).putInt(0x20746d66)
                .putInt(16).putShort((short) 1).putShort((short) 2).putInt(rate)
                .putInt(rate * 4).putShort((short) 4).putShort((short) 16).putInt(0x61746164).putInt(size);
        for (int i = 0; i < frames; i++) {
            short sample = (short)(1000 * Math.sin(i * 2 * Math.PI * hz / rate));
            wave.putShort(sample).putShort(sample);
        }
        File result = File.createTempFile("queue-tone", ".wav", activity.getCacheDir());
        try (FileOutputStream output = new FileOutputStream(result)) { output.write(wave.array()); }
        return result;
    }

    @Test public void systemTransportControlsOneClockAndAdvancesWithoutPage() throws Exception {
        assumeTrue(BuildConfig.INTERNAL_NATIVE_QUEUE);
        Context context = instrumentation.getTargetContext();
        CountDownLatch bound = new CountDownLatch(1), preparing = new CountDownLatch(1), release = new CountDownLatch(1);
        AtomicReference<PlaybackService> service = new AtomicReference<>();
        ServiceConnection connection = new ServiceConnection() {
            @Override public void onServiceConnected(ComponentName name, IBinder binder) {
                service.set(((PlaybackService.LocalBinder)binder).service());
                bound.countDown();
            }
            @Override public void onServiceDisconnected(ComponentName name) { }
        };
        File first = tone(330), second = tone(550);
        AtomicInteger opens = new AtomicInteger();
        assertTrue(context.bindService(new Intent(context, PlaybackService.class), connection, Context.BIND_AUTO_CREATE));
        try {
            assertTrue(bound.await(5, TimeUnit.SECONDS));
            instrumentation.runOnMainSync(() -> service.get().sources = (id, quality, mode) -> extractor -> {
                if (!id.equals("101") && !id.equals("102")) throw new IOException("Unknown fixture track");
                if (opens.incrementAndGet() == 1) {
                    preparing.countDown();
                    try {
                        if (!release.await(8, TimeUnit.SECONDS)) throw new IOException("Prepare timeout");
                    } catch (InterruptedException e) { throw new IOException(e); }
                }
                extractor.setDataSource((id.equals("101") ? first : second).getPath());
            });
            instrumentation.runOnMainSync(() -> service.get().lyrics = id -> {
                JSONArray lines = new JSONArray()
                        .put(new JSONObject().put("timeMs", 0).put("text", id + " intro"))
                        .put(new JSONObject().put("timeMs", 1500).put("text", id + " verse"));
                return NativeLyricTimeline.fromResponse(new JSONObject().put("code", 0)
                        .put("data", new JSONObject().put("trackId", id).put("lines", lines)), id);
            });
            MediaController controller = new MediaController(context, service.get().sessionToken());
            JSONArray tracks = new JSONArray();
            for (String id : new String[]{"101", "102"})
                tracks.put(new JSONObject().put("id", id).put("title", id).put("durationMs", 6000));
            JSONObject initial = state("ready").getJSONObject("data");
            JSONObject response = request(new JSONObject().put("action", "replace")
                    .put("generation", initial.getLong("generation")).put("index", 0).put("quality", "lossless")
                    .put("mining", true).put("mode", "auto").put("tracks", tracks), "start");
            assertTrue(response.toString(), response.getBoolean("ok"));
            assertTrue(preparing.await(5, TimeUnit.SECONDS));
            controller.getTransportControls().seekTo(1500);
            until("seek not accepted during preparation", () -> controller.getPlaybackState().getPosition() == 1500);
            release.countDown();
            until("first track playback head did not move", () -> controller.getPlaybackState().getPosition() > 1700);
            assertEquals("mining", awaitRoute());
            until("card lyric did not follow the seek", () -> "101 verse".equals(
                    controller.getMetadata().getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE)));

            instrumentation.runOnMainSync(() -> {
                web.loadUrl("about:blank");
                activity.moveTaskToBack(true);
            });
            awaitJs("location.href === 'about:blank'");
            controller.getTransportControls().pause();
            until("media pause failed", () -> controller.getPlaybackState().getState() == PlaybackState.STATE_PAUSED);
            long paused = controller.getPlaybackState().getPosition();
            Thread.sleep(350);
            assertEquals(paused, controller.getPlaybackState().getPosition());
            controller.getTransportControls().play();
            until("media resume failed", () -> controller.getPlaybackState().getPosition() > paused + 200);
            until("no natural next track without web page", () -> {
                MediaMetadata metadata = controller.getMetadata();
                return metadata != null && "102".equals(metadata.getString(MediaMetadata.METADATA_KEY_TITLE))
                        && "102 intro".equals(metadata.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE))
                        && controller.getPlaybackState().getPosition() > 150;
            });
            assertEquals("stale decoder was reopened", 3, opens.get());
        } finally {
            release.countDown();
            instrumentation.runOnMainSync(() -> {
                if (service.get() == null) return;
                try {
                    JSONObject snapshot = service.get().nativeRequest(new JSONObject().put("action", "state"));
                    if (!snapshot.getString("id").isEmpty()) service.get().nativeRequest(new JSONObject().put("action", "stop")
                            .put("generation", snapshot.getLong("generation")));
                } catch (Exception e) { throw new AssertionError(e); }
                service.get().sources = MemberPlaybackSource::new;
                service.get().lyrics = MemberPlaybackSource::loadLyrics;
            });
            context.unbindService(connection);
            first.delete(); second.delete();
        }
    }

    private String awaitRoute() throws Exception {
        String route = "";
        for (int i = 0; i < 30; i++) {
            route = state("route" + i).getJSONObject("data").getString("route");
            if ("mining".equals(route)) break;
            Thread.sleep(50);
        }
        return route;
    }

    @Test public void internalBridgeMatchesBuildFlagAndDeniesUnauthenticatedPlayback() throws Exception {
        // Binding is asynchronous. With validation on, wait until the real service is attached.
        JSONObject initial = state("initial");
        if (!BuildConfig.INTERNAL_NATIVE_QUEUE) {
            assertFalse("ordinary builds must reject the internal command", initial.getBoolean("ok"));
            return;
        }
        for (int i = 0; i < 100 && !initial.optBoolean("ok"); i++) {
            Thread.sleep(50);
            initial = state("bind" + i);
        }
        assertTrue("service did not bind", initial.optBoolean("ok"));
        String cookie = CookieManager.getInstance().getCookie(NavigationPolicy.HOME);
        assumeTrue("Use an isolated install without a membership session", cookie == null ||
                !cookie.contains("mqm_refresh_token="));
        JSONObject item = new JSONObject().put("id", "123456789").put("title", "fixture")
                .put("durationMs", 10000);
        JSONObject replace = new JSONObject().put("action", "replace")
                .put("generation", initial.getJSONObject("data").getLong("generation"))
                .put("quality", "standard").put("mode", "auto").put("index", 0)
                .put("tracks", new JSONArray().put(item));
        JSONObject accepted = request(replace, "replace");
        assertTrue("queue request must reach the service", accepted.optBoolean("ok"));
        JSONObject last = null;
        for (int i = 0; i < 150; i++) {
            Thread.sleep(50);
            JSONObject reply = state("error" + i);
            if (!reply.optBoolean("ok")) continue;
            last = reply.getJSONObject("data");
            if (!last.optString("error").isEmpty()) break;
        }
        assertNotNull(last);
        assertEquals("unauthorized source must return to idle", "idle", last.getString("status"));
        assertEquals("failed lookup must not retain a selected track", "", last.getString("id"));
        assertEquals("no playback clock without authorization", 0, last.getLong("position"));
        assertFalse("failure must be observable through the bridge", last.getString("error").isEmpty());
    }
}
