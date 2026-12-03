package cn.miningqwq.music;

import java.util.Map;
import java.util.TreeMap;
import org.json.JSONArray;
import org.json.JSONObject;

/** Line-level metadata for the system card, indexed by the output clock in milliseconds. */
final class NativeLyricTimeline {
    static final NativeLyricTimeline EMPTY = new NativeLyricTimeline(new TreeMap<>());
    private final TreeMap<Long, String> lines;

    private NativeLyricTimeline(TreeMap<Long, String> lines) { this.lines = lines; }

    static NativeLyricTimeline fromResponse(JSONObject response, String trackId) {
        return response.optInt("code", -1) == 0 ? fromTrack(response.optJSONObject("data"), trackId) : EMPTY;
    }

    static NativeLyricTimeline fromTrack(JSONObject data, String trackId) {
        if (data == null || !trackId.equals(data.optString("trackId"))) return EMPTY;
        JSONArray rows = data.optJSONArray("lines");
        if (rows == null) return EMPTY;
        TreeMap<Long, String> lines = new TreeMap<>();
        int count = 0;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || !(row.opt("timeMs") instanceof Number) || !(row.opt("text") instanceof String)) continue;
            long ms = row.optLong("timeMs", -1);
            String text = row.optString("text").trim();
            if (ms < 0 || text.isEmpty()) continue;
            lines.put(ms, text.substring(0, Math.min(text.length(), 512)));
            count++;
        }
        if (lines.isEmpty() || (count > 1 && lines.lastKey() == 0)) return EMPTY;
        return new NativeLyricTimeline(lines);
    }

    String at(long positionMs) {
        Map.Entry<Long, String> current = lines.floorEntry(positionMs);
        return current == null ? "" : current.getValue();
    }
}
