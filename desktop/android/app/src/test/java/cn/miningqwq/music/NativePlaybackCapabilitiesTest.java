package cn.miningqwq.music;

import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class NativePlaybackCapabilitiesTest {
    @Test public void productionDoesNotExposeDebugProbeAsPlayback() throws Exception {
        JSONObject caps = NativePlaybackCapabilities.snapshot();
        assertEquals(1, caps.getInt("version"));
        for (String name : new String[]{"nativePlayback", "eq", "mining", "backgroundQueue"})
            assertFalse(name, caps.getBoolean(name));
    }
}
