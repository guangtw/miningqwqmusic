package cn.miningqwq.music;

import android.app.DownloadManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.util.Log;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Collections;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

/** Starts the launcher on an offline AVD with an interrupted v1 library and a local system download. */
public class OfflineLibraryInstrumentedTest extends OfflineWebViewFixture {
    private final String download = UUID.randomUUID().toString();
    private final String cache = UUID.randomUUID().toString();
    private final String interrupted = UUID.randomUUID().toString();
    private final String expired = UUID.randomUUID().toString();
    private final String leastRecent = UUID.randomUUID().toString();
    private final String recent = UUID.randomUUID().toString();
    private SharedPreferences index;
    private SharedPreferences ownership;
    private DownloadManager manager;
    private File transfer;
    private long job;

    @Before public void prepareOfflineEmulator() throws Exception {
        // Keep the ordinary connected suite and real installations out of this fixture.
        Assume.assumeTrue("Run the offline fixture explicitly", "true".equals(
                InstrumentationRegistry.getArguments().getString("offlineFixture")));
        useOfflineEmulator();
        SharedPreferences existing = context.getSharedPreferences("offline-audio-v1", Context.MODE_PRIVATE);
        manager = context.getSystemService(DownloadManager.class);
        ownership = context.getSharedPreferences("qa-offline-library-ownership", Context.MODE_PRIVATE);
        Set<String> previous = ownership.getStringSet("ids", java.util.Collections.emptySet());
        if (!previous.isEmpty()) {
            for (String key : existing.getAll().keySet()) {
                assertTrue("Refuse to clean another installation's entry",
                        (key.startsWith("entry:") && previous.contains(key.substring(6)))
                                || key.equals("enabled") || key.equals("budget"));
            }
            clearOwned(existing, previous);
        }
        assertTrue("Use an empty test installation", existing.getAll().isEmpty());
        Set<String> ids = new HashSet<>(Arrays.asList(download, cache, interrupted, expired, leastRecent, recent));
        assertTrue(ownership.edit().putStringSet("ids", ids).commit());
        index = existing;
        JSONObject cached = row(cache, "cache", "ready").put("verifiedAt", System.currentTimeMillis());
        Files.write(new File(library, cache + ".audio").toPath(), wav);

        transfer = transferFile(download);
        job = registerCompletedTransfer(transfer);
        // Simulate the crash window after OS enqueue and before recording its returned id.
        JSONObject queued = row(download, "download", "queued");
        JSONObject lost = row(interrupted, "download", "queued").put("trackId", "907002");
        assertTrue(index.edit().putString("entry:" + cache, cached.toString())
                .putString("entry:" + download, queued.toString())
                .putString("entry:" + interrupted, lost.toString()).commit());
    }

    @Test public void coldLauncherRecoversDownloadThenPlaysSeeksAndKeepsItAfterClearingCache() throws Exception {
        launch();
        JSONObject capabilities = request("capabilities");
        assertEquals(1, capabilities.getInt("version"));
        assertFalse(capabilities.getBoolean("processedAssetDownload"));
        assertFalse(capabilities.getBoolean("cacheEnabled"));
        JSONArray initial = request("list").getJSONArray("entries");
        assertEquals(3, initial.length());
        JSONObject ready = findRow(initial, download);
        assertEquals("ready", ready.getString("status"));
        assertEquals(wav.length, ready.getLong("writtenBytes"));
        assertEquals("lossless", ready.getString("quality"));
        assertEquals("standard", ready.getString("level"));
        assertFalse(ready.has("url"));
        assertFalse(ready.has("md5"));
        assertFalse(ready.has("job"));
        assertEquals("ready", findRow(initial, cache).getString("status"));
        JSONObject failed = findRow(initial, interrupted);
        assertEquals("failed", failed.getString("status"));
        assertEquals("interrupted", failed.getString("error"));
        retryAndCancelOffline();
        assertArrayEquals(wav, Files.readAllBytes(new File(library, download + ".audio").toPath()));

        play(download);
        seekAndResume();
        String url = NavigationPolicy.ORIGIN + NativeOfflineAudio.MEDIA_PATH + download;
        checkRead(url, null, 0, wav.length - 1);
        checkRead(url, "bytes=12-15", 12, 15);
        int lastThree = wav.length - 3;
        checkRead(url, "bytes=" + lastThree + "-", lastThree, wav.length - 1);
        checkRead(url, "bytes=-3", lastThree, wav.length - 1);
        checkUnsatisfiableRange(url);

        js("document.querySelector('#tab-cache').click();document.querySelector('#clear-cache').click()");
        await("!document.querySelector('#confirmation').hidden");
        js("document.querySelector('#confirm-action').click()");
        await("document.querySelector('#cache').children.length === 0");
        assertFalse(new File(library, cache + ".audio").exists());
        closeActivity();
        launch();
        JSONArray after = request("list").getJSONArray("entries");
        assertEquals(1, after.length());
        assertEquals("ready", findRow(after, download).getString("status"));
        reconnectKeepsPlaybackAndReturnsHomeWhenIdle();
    }

    private void checkRead(String url, String header, int start, int end) throws Exception {
        String options = header == null ? "{}" : "{headers:{Range:" + JSONObject.quote(header) + "}}";
        JSONObject received = result("(async()=>{const url=" + JSONObject.quote(url) + ";"
                + "try{const r=await fetch(url," + options + ");const bytes=new Uint8Array(await r.arrayBuffer());"
                + "return {status:r.status,range:r.headers.get('Content-Range'),size:r.headers.get('Content-Length'),"
                + "length:bytes.length,sample:Array.from(bytes.slice(0,4))}}catch(e){"
                + "const plain=await fetch(url).then(r=>r.status,err=>String(err));"
                + "throw Error('fetch '+" + JSONObject.quote(String.valueOf(header)) + "+' '+e+'; plain='+plain"
                + "+'; origin='+location.origin+'; base='+document.baseURI+'; secure='+isSecureContext)}})()");
        assertEquals(header, header == null ? 200 : 206, received.getInt("status"));
        if (header == null) assertTrue(received.isNull("range"));
        else assertEquals("bytes " + start + "-" + end + "/" + wav.length, received.getString("range"));
        int length = end - start + 1;
        assertEquals(header, length, received.getInt("length"));
        // RFC 9110 permits equivalent repeated Content-Length values; the WebView can combine them.
        for (String value : received.getString("size").split(",")) {
            assertEquals(header, Integer.toString(length), value.trim());
        }
        JSONArray sample = received.getJSONArray("sample");
        assertEquals(Math.min(4, length), sample.length());
        for (int i = 0; i < sample.length(); i++) assertEquals(header, wav[start + i] & 255, sample.getInt(i));
    }

    private void checkUnsatisfiableRange(String url) throws Exception {
        String range = "bytes=" + wav.length + "-";
        WebResourceRequest invalid = new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return false; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return false; }
            @Override public String getMethod() { return "GET"; }
            @Override public Map<String, String> getRequestHeaders() { return Collections.singletonMap("Range", range); }
        };
        WebResourceResponse nativeReply = new ShellWebViewClient(activity).shouldInterceptRequest(web, invalid);
        assertNotNull(nativeReply);
        assertEquals(416, nativeReply.getStatusCode());
        assertEquals("bytes */" + wav.length, nativeReply.getResponseHeaders().get("Content-Range"));
        JSONObject browser = result("(async()=>{try{const r=await fetch(" + JSONObject.quote(url)
                + ",{headers:{Range:" + JSONObject.quote(range) + "}});return {status:r.status,"
                + "range:r.headers.get('Content-Range')}}catch(e){return {error:e.name}}})()");
        if (browser.has("status")) {
            assertEquals(416, browser.getInt("status"));
            assertEquals("bytes */" + wav.length, browser.getString("range"));
        } else {
            assertEquals("TypeError", browser.getString("error"));
        }
        Log.i("OfflineProcessQA", "unsatisfiable range: native=416 WebView=" + browser);
    }

    private void reconnectKeepsPlaybackAndReturnsHomeWhenIdle() throws Exception {
        requireOffline();
        // AVD stays disconnected. Substitute only the exact destination document;
        // the activity's existing WebViewClient still handles navigation and local media.
        AtomicReference<WebViewClient> previous = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> {
            WebViewClient client = web.getWebViewClient();
            previous.set(client);
            web.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return client.shouldOverrideUrlLoading(view, request);
                }

                @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    if (request.isForMainFrame() && "GET".equals(request.getMethod())
                            && NavigationPolicy.HOME.equals(request.getUrl().toString())) {
                        String html = "<!doctype html><meta charset=utf-8><title>Offline QA home</title>";
                        return new WebResourceResponse("text/html", "UTF-8",
                                new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
                    }
                    return client.shouldInterceptRequest(view, request);
                }

                @Override public void onPageStarted(WebView view, String url, Bitmap icon) {
                    client.onPageStarted(view, url, icon);
                }

                @Override public void onPageCommitVisible(WebView view, String url) {
                    client.onPageCommitVisible(view, url);
                }

                @Override public void onPageFinished(WebView view, String url) {
                    client.onPageFinished(view, url);
                }
            });
        });
        try {
            // Keep the eight-second fixture playing while the slow AVD dispatches the native event.
            js("document.querySelector('#player').loop=true;window.__qaOnline=0;"
                    + "window.addEventListener('mining-offline-online',()=>window.__qaOnline++);void 0");
            play(download);
            js("window.__qaReconnectPosition=document.querySelector('#player').currentTime");
            await("(()=>{const a=document.querySelector('#player');return a.loop && !a.paused && !a.ended "
                    + "&& Math.abs(a.currentTime-window.__qaReconnectPosition)>0.05})()");
            signalValidatedNetwork();
            await("window.__qaOnline === 1 && location.pathname === '/__android/offline' "
                    + "&& !document.querySelector('#player').paused");
            js("document.querySelector('[data-entry-id=\"" + download + "\"] [data-action=remove]').click()");
            await("!document.querySelector('#confirmation').hidden");
            js("document.querySelector('#confirm-action').click()");
            await("document.querySelector('#downloads').children.length === 0");
            assertFalse(index.contains("entry:" + download));
            signalValidatedNetwork();
            await("document.title === 'Offline QA home' && location.href === " + JSONObject.quote(NavigationPolicy.HOME));
            requireOffline();
        } finally {
            instrumentation.runOnMainSync(() -> web.setWebViewClient(previous.get()));
        }
    }

    private void signalValidatedNetwork() throws Exception {
        Field pending = MainActivity.class.getDeclaredField("reconnected");
        Method notifyPage = MainActivity.class.getDeclaredMethod("deliverReconnect");
        pending.setAccessible(true);
        notifyPage.setAccessible(true);
        instrumentation.runOnMainSync(() -> {
            try {
                pending.setBoolean(activity, true);
                notifyPage.invoke(activity);
            } catch (ReflectiveOperationException error) { throw new AssertionError(error); }
        });
    }

    private void retryAndCancelOffline() throws Exception {
        requireOffline();
        JSONObject source = new JSONObject().put("bytes", wav.length).put("mime", "audio/wav")
                .put("durationMs", 1000 * SECONDS).put("level", "standard")
                .put("md5", hex(MessageDigest.getInstance("MD5").digest(wav)))
                .put("url", "https://offline-fixture.invalid/" + interrupted + ".wav");
        JSONObject payload = new JSONObject().put("kind", "download").put("quality", "lossless")
                .put("track", new JSONObject().put("id", "907002").put("name", "Offline QA " + interrupted))
                .put("source", source).put("unmeteredOnly", true);
        assertStartRejected(payload, "unsupported_source");
        source.put("url", "https://offline-fixture.music.126.net/" + interrupted + ".wav");
        payload.put("processedAsset", true);
        assertStartRejected(payload, "unsupported_source");
        payload.remove("processedAsset");
        payload.put("kind", "cache");
        assertEquals(0, request("start", payload).length());
        payload.put("kind", "download");
        requireOffline();
        // Even a well-formed proposal from the trusted page cannot enqueue without site approval.
        assertStartRejected(payload, "transfer_failed");
        assertEquals("failed", findRow(request("list").getJSONArray("entries"), interrupted).getString("status"));
        String approved = "https://offline-fixture.music.126.net/approved-" + interrupted + ".wav";
        AtomicReference<String> endpointSeen = new AtomicReference<>();
        NativeOfflineAudio original = activity.offlineAudio();
        replaceLibrary(new NativeOfflineAudio(context, (endpoint, cookie, proposed, trackId) -> {
            endpointSeen.set(endpoint);
            JSONObject data = new JSONObject().put("trackId", trackId).put("sourceTrackId", trackId)
                    .put("url", approved).put("access", "free").put("preview", false)
                    .put("offline", new JSONObject(proposed.toString()).put("url", approved));
            return NativeOfflineAudio.verifiedDescriptor(new JSONObject().put("code", 0).put("data", data), proposed, trackId, false);
        }));
        long systemJob = 0;
        try {
            JSONObject retry = request("start", payload);
            assertEquals(interrupted, retry.getString("id"));
            assertEquals("queued", retry.getString("status"));
            assertEquals(interrupted, request("start", payload).getString("id"));
            JSONObject queued = findRow(request("list").getJSONArray("entries"), interrupted);
            assertEquals("queued", queued.getString("status"));
            assertEquals(0, queued.getLong("writtenBytes"));
            systemJob = new JSONObject(index.getString("entry:" + interrupted, "")).getLong("job");
            assertTrue(systemJob > 0);
            assertEquals(NavigationPolicy.ORIGIN + "/api/music/track/907002/download-url?level=lossless&offline=v1",
                    endpointSeen.get());
            try (Cursor os = manager.query(new DownloadManager.Query().setFilterById(systemJob))) {
                assertNotNull(os);
                assertTrue(os.moveToFirst());
                assertEquals(approved, os.getString(os.getColumnIndexOrThrow(DownloadManager.COLUMN_URI)));
            }
            JSONObject lookup = new JSONObject().put("id", interrupted).put("trackId", "907002")
                    .put("quality", "lossless");
            assertFalse(request("find", lookup).has("url"));
        } finally {
            try { request("remove", new JSONObject().put("id", interrupted)); }
            finally { replaceLibrary(original); }
        }
        assertEquals(2, request("list").getJSONArray("entries").length());
        assertFalse(index.contains("entry:" + interrupted));
        try (Cursor jobs = manager.query(new DownloadManager.Query().setFilterById(systemJob))) {
            assertNotNull(jobs);
            assertFalse("Cancelled system transfer is still queued", jobs.moveToFirst());
        }
        requireOffline();
    }

    // Both WebView and DownloadManager stay real. Only the authoritative response is substituted
    // by the test APK; production MainActivity always constructs the fixed-origin resolver.
    private void replaceLibrary(NativeOfflineAudio next) throws Exception {
        Field field = MainActivity.class.getDeclaredField("offlineAudio");
        field.setAccessible(true);
        instrumentation.runOnMainSync(() -> {
            try {
                activity.offlineAudio().stopObserving();
                field.set(activity, next);
                next.startObserving();
            } catch (IllegalAccessException error) { throw new AssertionError(error); }
        });
    }

    private void assertStartRejected(JSONObject payload, String code) throws Exception {
        JSONObject answer = result("MiningOffline.request('start'," + payload
                + ").then(()=>({code:'accepted'}),e=>({code:e.message}))");
        assertEquals(code, answer.getString("code"));
    }

    @Test public void expiresAndEvictsOnlyTheLeastRecentlyUsedCache() throws Exception {
        long now = System.currentTimeMillis();
        long old = now - TimeUnit.DAYS.toMillis(8);
        Files.write(new File(library, expired + ".audio").toPath(), wav);
        JSONObject stale = row(expired, "cache", "ready").put("trackId", "907005")
                .put("createdAt", old).put("verifiedAt", old).put("lastUsedAt", old);
        SharedPreferences.Editor fixtures = index.edit().putString("entry:" + expired, stale.toString());

        // Two 33 MiB, 16-bit silent WAVs. Sparse PCM keeps emulator disk usage small.
        long size = 33L * 1024 * 1024 + 44;
        ByteBuffer header = ByteBuffer.wrap(java.util.Arrays.copyOf(wav, 44)).order(ByteOrder.LITTLE_ENDIAN);
        header.putInt(4, (int) size - 8).putInt(28, RATE * 2).putShort(32, (short) 2)
                .putShort(34, (short) 16).putInt(40, (int) size - 44);
        for (String id : new String[]{leastRecent, recent}) {
            File file = new File(library, id + ".audio");
            try (RandomAccessFile out = new RandomAccessFile(file, "rw")) {
                out.write(header.array());
                out.setLength(size);
            }
            MessageDigest digest = MessageDigest.getInstance("MD5");
            try (InputStream in = Files.newInputStream(file.toPath())) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) digest.update(buffer, 0, read);
            }
            long lastUsed = id.equals(leastRecent) ? now - TimeUnit.DAYS.toMillis(2) : now;
            JSONObject cached = row(id, "cache", "ready").put("trackId", id.equals(leastRecent) ? "907003" : "907004")
                    .put("bytes", size).put("writtenBytes", size).put("durationMs", (size - 44) * 1000 / (RATE * 2))
                    .put("md5", hex(digest.digest())).put("verifiedAt", now).put("lastUsedAt", lastUsed);
            fixtures.putString("entry:" + id, cached.toString());
        }
        assertTrue(fixtures.commit());
        launch();
        JSONArray before = request("list").getJSONArray("entries");
        assertEquals("expired cache should already be gone", 5, before.length());
        assertFalse(index.contains("entry:" + expired));
        assertFalse(new File(library, expired + ".audio").exists());
        JSONObject settings = request("set-cache", new JSONObject().put("enabled", true).put("maxBytes", 64L * 1024 * 1024));
        assertEquals(64L * 1024 * 1024, settings.getLong("maxCacheBytes"));
        JSONArray after = request("list").getJSONArray("entries");
        assertEquals(4, after.length());
        assertEquals("ready", findRow(after, recent).getString("status"));
        assertEquals("ready", findRow(after, cache).getString("status"));
        assertEquals("ready", findRow(after, download).getString("status"));
        assertFalse(index.contains("entry:" + leastRecent));
        assertFalse(new File(library, leastRecent + ".audio").exists());
    }

    @After public void removeFixtures() throws Exception {
        closeActivity();
        if (index == null) return;
        if (job > 0) manager.remove(job);
        if (transfer != null) Files.deleteIfExists(transfer.toPath());
        Set<String> ids = ownership.getStringSet("ids", java.util.Collections.emptySet());
        clearOwned(index, ids);
        assertTrue(ownership.edit().remove("ids").commit());
    }

    private void clearOwned(SharedPreferences entries, Set<String> ids) throws Exception {
        SharedPreferences.Editor cleanup = entries.edit().remove("enabled").remove("budget");
        for (String id : ids) {
            assertEquals(id, UUID.fromString(id).toString());
            String saved = entries.getString("entry:" + id, null);
            if (saved != null) {
                long recordedJob = new JSONObject(saved).optLong("job");
                if (recordedJob > 0) manager.remove(recordedJob);
            }
            cleanup.remove("entry:" + id);
            Files.deleteIfExists(new File(library, id + ".audio").toPath());
            Files.deleteIfExists(new File(library, id + ".part").toPath());
            Files.deleteIfExists(transferFile(id).toPath());
        }
        assertTrue(cleanup.commit());
        for (String id : ids) assertFalse(entries.contains("entry:" + id));
    }
}
