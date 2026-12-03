package cn.miningqwq.music;

import org.json.JSONObject;
import org.junit.Test;
import java.io.IOException;
import static org.junit.Assert.*;

public class MemberPlaybackSourceTest {
    private JSONObject track() throws Exception {
        return new JSONObject().put("code", 0).put("data", new JSONObject().put("trackId", "108485")
                .put("preview", false).put("access", "vip").put("resolvedVia", "primary")
                .put("authorizationScope", "authorized").put("url", "https://m7.music.126.net/demo.flac"));
    }

    @Test public void acceptsFullMemberPlaybackWithoutOfflineGrant() throws Exception {
        assertEquals("https://m7.music.126.net/demo.flac", MemberPlaybackSource.verify(track(), "108485"));
        assertEquals("https://echo.miningqwq.cn/api/music/track/108485/play-url?level=hires&unblockMode=auto",
                NativeOfflineAudio.playbackEndpoint("108485", "hires", "auto"));
    }

    @Test public void rejectsUnconfirmedEntitlementOrRecording() throws Exception {
        for (Object[] invalid : new Object[][] {{"authorizationScope", "guest"}, {"preview", true}, {"access", "paid"},
                {"restrictionReason", "trial"}, {"sourceTrackId", "77"}, {"url", "https://example.test/a.flac"}}) {
            JSONObject r = track();
            r.getJSONObject("data").put((String)invalid[0], invalid[1]);
            assertThrows(IOException.class, () -> MemberPlaybackSource.verify(r, "108485"));
        }
    }
}
