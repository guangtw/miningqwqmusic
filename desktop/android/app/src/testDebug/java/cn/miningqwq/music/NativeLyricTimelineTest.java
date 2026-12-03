package cn.miningqwq.music;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class NativeLyricTimelineTest {
    private JSONObject row(long timeMs, String text) throws Exception {
        return new JSONObject().put("timeMs", timeMs).put("text", text);
    }
    private JSONObject response(JSONArray rows) throws Exception {
        return new JSONObject().put("code", 0).put("data", new JSONObject().put("trackId", "101").put("lines", rows));
    }

    @Test public void seeksByOutputPositionThroughBothOccurrencesOfTheChorus() throws Exception {
        NativeLyricTimeline timeline = NativeLyricTimeline.fromResponse(response(new JSONArray()
                .put(row(115880, "副歌")).put(row(108800, "副歌")).put(row(112450, "过门"))), "101");
        assertEquals("", timeline.at(100000));
        assertEquals("副歌", timeline.at(116000));
        assertEquals("过门", timeline.at(115879));
        assertEquals("过门", timeline.at(115879));
        assertEquals("副歌", timeline.at(108800));
    }

    @Test public void dropsOtherTracksAndPlainTextWithoutATimeline() throws Exception {
        JSONObject timed = response(new JSONArray().put(row(500, "旧歌")));
        assertEquals("", NativeLyricTimeline.fromResponse(timed, "102").at(1100));
        JSONObject plain = response(new JSONArray().put(row(0, "第一行")).put(row(-1, "无效")).put(row(0, "第二行")));
        assertEquals("", NativeLyricTimeline.fromResponse(plain, "101").at(900));
        assertEquals("", NativeLyricTimeline.fromResponse(timed.put("code", 3002), "101").at(900));
    }
}
