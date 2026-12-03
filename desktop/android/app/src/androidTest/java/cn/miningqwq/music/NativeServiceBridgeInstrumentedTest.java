package cn.miningqwq.music;

import android.app.Instrumentation;
import android.content.Intent;
import android.content.Context;
import android.webkit.WebView;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.json.JSONTokener;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.Assert.*;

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

    @Test public void webPlayerHasNoSecondPlaybackQueue() throws Exception {
        assertEquals("true", js("typeof window.MiningMemberQueue === 'undefined'"));
        JSONObject reply = state("retired");
        assertFalse(reply.getBoolean("ok"));
        assertEquals("Native transport unavailable", reply.getString("error"));
    }
}
