package cn.miningqwq.music;

import org.json.JSONObject;
import org.junit.Test;

import java.io.IOException;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Arrays;

import static org.junit.Assert.*;

public class NativeOfflineAuthorizationTest {
    @Test public void legacyCacheMergeKeepsNewestAndNeverDeletesDownloads() throws Exception {
        JSONObject old = new JSONObject().put("id", "old").put("trackId", "12").put("kind", "cache").put("createdAt", 1);
        JSONObject latest = new JSONObject().put("id", "latest").put("trackId", "12").put("kind", "cache").put("createdAt", 2);
        JSONObject download = new JSONObject().put("id", "download").put("trackId", "12").put("kind", "download").put("createdAt", 3);
        assertEquals(Collections.singletonList(old), NativeOfflineAudio.legacyCacheDuplicates(Arrays.asList(old, latest, download)));
        old.put("createdAt", 2);
        assertEquals(Arrays.asList(old, latest), NativeOfflineAudio.legacyCacheDuplicates(Arrays.asList(old, latest, download)));
    }
    @Test public void supersedingCacheCancelsAllQualitiesButNotDownloadsOrOtherTracks() throws Exception {
        Map<String, JSONObject> grants = new HashMap<>();
        grants.put("old", new JSONObject().put("trackId", "12").put("kind", "cache").put("quality", "lossless"));
        grants.put("otherQuality", new JSONObject().put("trackId", "12").put("kind", "cache").put("quality", "exhigh"));
        grants.put("download", new JSONObject().put("trackId", "12").put("kind", "download"));
        grants.put("otherTrack", new JSONObject().put("trackId", "13").put("kind", "cache"));
        NativeOfflineAudio.cancelCacheGrants(grants, "12");
        assertEquals(2, grants.size());
        assertTrue(grants.containsKey("download"));
        assertTrue(grants.containsKey("otherTrack"));
    }
    private static final String OLD = "https://old.music.126.net/fixture.wav";
    private static final String NEW = "https://fresh.music.126.net/fixture.wav";

    private static JSONObject descriptor(String url) throws Exception {
        return new JSONObject().put("url", url).put("mime", "audio/wav").put("level", "standard")
                .put("bytes", 1234).put("durationMs", 2000).put("md5", "900150983cd24fb0d6963f7d28e17f72");
    }

    private static JSONObject reply() throws Exception {
        return new JSONObject().put("code", 0).put("data", new JSONObject().put("trackId", "12")
                .put("url", NEW).put("access", "free").put("preview", false).put("resolvedVia", "primary")
                .put("offline", descriptor(NEW)));
    }

    @Test public void endpointsOnlyTakeValidatedComponentsAndSessionCookieIsScoped() throws Exception {
        assertEquals(NavigationPolicy.ORIGIN + "/api/music/track/12/play-url?level=standard&offline=v1&unblockMode=force_off",
                NativeOfflineAudio.grantEndpoint("12", "cache", "standard", "force_off"));
        assertEquals(NavigationPolicy.ORIGIN + "/api/music/track/12/download-url?level=standard&offline=v1",
                NativeOfflineAudio.grantEndpoint("12", "download", "standard", "auto"));
        assertThrows(IOException.class, () -> NativeOfflineAudio.grantEndpoint("../12", "cache", "standard", "auto"));
        assertThrows(IOException.class, () -> NativeOfflineAudio.grantEndpoint("12", "cache", "standard&x=1", "auto"));
        assertThrows(IOException.class, () -> NativeOfflineAudio.grantEndpoint("12", "cache", "standard", "other"));
        assertEquals("mqm_refresh_token=fixture", NativeOfflineAudio.sessionCookie("theme=1; mqm_refresh_token=fixture; mute=0"));
        assertEquals("", NativeOfflineAudio.sessionCookie("theme=1"));
        assertThrows(IOException.class, () -> NativeOfflineAudio.sessionCookie("mqm_refresh_token=a; mqm_refresh_token=b"));
        assertThrows(IOException.class, () -> NativeOfflineAudio.sessionCookie("mqm_refresh_token=a\r\nb"));
    }

    @Test public void usesOnlyNewlyAuthorizedServerUrlAndMatchesFiveIdentityFields() throws Exception {
        assertEquals(NEW, NativeOfflineAudio.verifiedDescriptor(reply(), descriptor(OLD), "12", false).getString("url"));
        String[] fields = {"md5", "durationMs", "mime", "level", "bytes"};
        Object[] other = {"0".repeat(32), 2001, "audio/mp4", "higher", 1235};
        for (int i = 0; i < fields.length; i++) {
            JSONObject proposed = descriptor(OLD).put(fields[i], other[i]);
            assertThrows(IOException.class, () -> NativeOfflineAudio.verifiedDescriptor(reply(), proposed, "12", false));
        }
    }

    @Test public void refusesMismatchedTrackRestrictedSourcesAndForeignHosts() throws Exception {
        assertThrows(IOException.class, () -> NativeOfflineAudio.verifiedDescriptor(reply(), descriptor(OLD), "13", false));
        String[] fields = {"preview", "access", "restrictionReason", "resolvedVia", "url", "sourceTrackId"};
        Object[] other = {true, "vip", "paid", "third-party", OLD, "13"};
        for (int i = 0; i < fields.length; i++) {
            JSONObject response = reply();
            response.getJSONObject("data").put(fields[i], other[i]);
            assertThrows(IOException.class, () -> NativeOfflineAudio.verifiedDescriptor(response, descriptor(OLD), "12", true));
        }
        JSONObject response = reply();
        response.getJSONObject("data").put("offline", descriptor("https://example.test/fixture.wav"));
        assertThrows(IOException.class, () -> NativeOfflineAudio.verifiedDescriptor(response, descriptor(OLD), "12", false));
    }

    @Test public void cancellationCannotDeleteExistingMediaOrResurrectRemovedDownloads() throws Exception {
        JSONObject saved = new JSONObject().put("trackId", "12").put("kind", "download")
                .put("quality", "higher").put("id", "saved");
        for (String status : new String[]{"ready", "transferring", "queued"}) {
            saved.put("status", status);
            String id = NativeOfflineAudio.authorizationId(Collections.singletonList(saved), "12", "download", "higher");
            assertNotEquals(saved.getString("id"), id);
            JSONObject checking = new JSONObject(saved.toString()).put("id", id).put("status", "queued");
            Map<String, JSONObject> pending = new HashMap<>();
            pending.put(id, checking);
            NativeOfflineAudio.cancelRemovedGrants(pending, id, null);
            assertTrue(pending.isEmpty());
            assertEquals(status, saved.getString("status"));
            pending.put(id, checking);
            NativeOfflineAudio.cancelRemovedGrants(pending, "saved", saved);
            assertTrue(pending.isEmpty());
        }
        saved.put("status", "failed");
        assertEquals("saved", NativeOfflineAudio.authorizationId(Collections.singletonList(saved), "12", "download", "higher"));
        saved.put("status", "ready").put("kind", "cache");
        assertNotEquals("saved", NativeOfflineAudio.authorizationId(Collections.singletonList(saved), "12", "cache", "higher"));
    }
}
