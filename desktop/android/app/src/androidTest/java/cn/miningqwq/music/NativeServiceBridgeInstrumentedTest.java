package cn.miningqwq.music;

import android.app.Instrumentation;
import android.content.Intent;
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
