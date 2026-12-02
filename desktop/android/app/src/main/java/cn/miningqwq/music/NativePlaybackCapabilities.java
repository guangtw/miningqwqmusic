package cn.miningqwq.music;

import org.json.JSONException;
import org.json.JSONObject;

/** Production capabilities only. The debug PCM probe is not a playback service. */
final class NativePlaybackCapabilities {
    private NativePlaybackCapabilities() {}

    static JSONObject snapshot() throws JSONException {
        return new JSONObject().put("version", 1).put("nativePlayback", false)
                .put("eq", false).put("mining", false).put("backgroundQueue", false);
    }
}
