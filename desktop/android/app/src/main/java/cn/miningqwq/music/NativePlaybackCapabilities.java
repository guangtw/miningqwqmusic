package cn.miningqwq.music;

import org.json.JSONException;
import org.json.JSONObject;

/** Production capabilities only. The debug PCM probe is not a playback service. */
final class NativePlaybackCapabilities {
    private NativePlaybackCapabilities() {}

    static JSONObject snapshot(boolean connected) throws JSONException {
        return new JSONObject().put("version", 1).put("nativePlayback", connected)
                .put("eq", connected).put("mining", connected).put("backgroundQueue", connected);
    }
}
