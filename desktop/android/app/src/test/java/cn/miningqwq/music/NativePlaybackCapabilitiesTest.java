package cn.miningqwq.music;

import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class NativePlaybackCapabilitiesTest {
    @Test public void connectedTransportAdvertisesImplementedCapabilities() throws Exception {
        JSONObject caps = NativePlaybackCapabilities.snapshot(true);
        assertTrue(caps.getBoolean("nativePlayback"));
        assertTrue(caps.getBoolean("mining"));
        assertTrue(caps.getBoolean("backgroundQueue"));
        assertFalse(caps.getBoolean("eq"));
    }
    @Test public void productionDoesNotExposeDebugProbeAsPlayback() throws Exception {
        JSONObject caps = NativePlaybackCapabilities.snapshot(false);
        assertEquals(1, caps.getInt("version"));
        for (String name : new String[]{"nativePlayback", "eq", "mining", "backgroundQueue"})
            assertFalse(name, caps.getBoolean(name));
    }
}
