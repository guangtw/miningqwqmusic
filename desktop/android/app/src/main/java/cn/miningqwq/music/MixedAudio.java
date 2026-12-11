package cn.miningqwq.music;

import android.media.AudioAttributes;
import android.media.MediaDataSource;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import androidx.webkit.JavaScriptReplyProxy;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.HashMap;

/** The opt-in decoder uses the media stream without requesting exclusive audio focus. */
final class MixedAudio {
    private final MainActivity owner;
    private final HandlerThread thread = new HandlerThread("MixedAudio");
    private final Handler worker;
    private MediaPlayer player;
    private JavaScriptReplyProxy page;
    private long generation, pendingSeek;
    private boolean prepared, wantsPlay, seeking, buffering;
    private int buffered;
    private final android.media.AudioManager manager;
    private final android.media.AudioFocusRequest focus;
    private boolean holdingFocus;
    private float volume;
    MixedAudio(MainActivity owner) {
        this.owner = owner;
        thread.start();
        worker = new Handler(thread.getLooper());
        manager = owner.getSystemService(android.media.AudioManager.class);
        focus = new android.media.AudioFocusRequest.Builder(android.media.AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()).setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener(change -> { if (holdingFocus && change < 0 && wantsPlay) pause(true); }, worker).build();
    }
    void handle(JSONObject message, JavaScriptReplyProxy reply) {
        // CookieManager is owned by WebView. Only copy cookies for our authenticated origin.
        String url = message.optString("url");
        String cookie = NavigationPolicy.isTrusted(url) ? android.webkit.CookieManager.getInstance().getCookie(url) : null;
        worker.post(() -> {
            try {
                String action = message.optString("action");
                long id = message.optLong("generation");
                if ("load".equals(action)) {
                    reset();
                    generation = id;
                    page = reply;
                    volume = (float)message.optDouble("volume", 1);
                    open(url, cookie);
                } else if (id == generation && player != null) {
                    switch (action) {
                        case "release": reset(); break;
                        case "play": wantsPlay = true; start(); break;
                        case "pause":
                            pause(false); break;
                        case "seek": pendingSeek = Math.max(0, message.optLong("value")); seek(); break;
                        case "volume": volume = (float)message.optDouble("value", 1); applyVolume(); break;
                    }
                }
            } catch (IOException | RuntimeException e) { fail(); }
        });
    }
    private void open(String source, String cookie) throws IOException {
        MediaPlayer current = new MediaPlayer();
        player = current;
        current.setWakeMode(owner, android.os.PowerManager.PARTIAL_WAKE_LOCK);
        current.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build());
        current.setOnPreparedListener(p -> {
            if (p != player) return;
            prepared = true;
            applyVolume();
            emit("loadedmetadata");
            emit("canplay");
            seek();
            start();
        });
        current.setOnSeekCompleteListener(p -> {
            if (p != player) return;
            seeking = false;
            if (pendingSeek >= 0) { seek(); return; }
            emit("seeked"); start();
        });
        current.setOnInfoListener((p, what, extra) -> {
            if (p == player && (what == MediaPlayer.MEDIA_INFO_BUFFERING_START || what == MediaPlayer.MEDIA_INFO_BUFFERING_END)) {
                buffering = what == MediaPlayer.MEDIA_INFO_BUFFERING_START;
                emit(buffering ? "waiting" : wantsPlay ? "playing" : "canplay");
            }
            return false;
        });
        current.setOnBufferingUpdateListener((p, percent) -> { if (p == player) { buffered = percent; emit("progress"); } });
        current.setOnCompletionListener(p -> { if (p == player) { wantsPlay = false; abandonFocus(); emit("ended"); } });
        current.setOnErrorListener((p, what, extra) -> { if (p == player) fail(); return true; });
        Uri uri = Uri.parse(source);
        if (NavigationPolicy.isTrusted(source) && uri.getPath().startsWith(NativeOfflineAudio.MEDIA_PATH)) {
            File file = owner.offlineAudio().readyMediaFile(uri.getPath());
            if (file == null) throw new IOException("Unavailable offline media");
            try (FileInputStream stream = new FileInputStream(file)) { current.setDataSource(stream.getFD()); }
            buffered = 100;
        } else if (source.startsWith("data:audio/wav;base64,") && source.length() <= 2000000) {
            final byte[] pcm = Base64.decode(source.substring(22), Base64.DEFAULT);
            current.setDataSource(new MediaDataSource() {
                public int readAt(long offset, byte[] out, int start, int length) {
                    if (offset < 0 || offset >= pcm.length) return -1;
                    int count = Math.min(length, pcm.length - (int)offset);
                    System.arraycopy(pcm, (int)offset, out, start, count);
                    return count;
                }
                public long getSize() { return pcm.length; }
                public void close() {}
            });
            buffered = 100;
        } else {
            if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null)
                throw new IOException("Unsupported media URI");
            HashMap<String, String> headers = new HashMap<>();
            if (cookie != null && !cookie.isEmpty()) {
                headers.put("Cookie", cookie);
                headers.put("android-allow-cross-domain-redirect", "0");
            }
            current.setDataSource(owner, uri, headers);
        }
        current.prepareAsync();
    }
    private void applyVolume() { if (prepared) player.setVolume(volume, volume); }
    private void abandonFocus() {
        if (holdingFocus) manager.abandonAudioFocusRequest(focus);
        holdingFocus = false;
    }
    private boolean audioPolicy() {
        if (owner.getSharedPreferences("mobile-playback", 0).getBoolean("mix", false)) {
            abandonFocus(); return true;
        }
        if (!holdingFocus) holdingFocus = manager.requestAudioFocus(focus) == android.media.AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        return holdingFocus;
    }
    void policyChanged() { worker.post(() -> { if (prepared && wantsPlay && !audioPolicy()) pause(true); }); }
    private void pause(boolean interrupted) {
        wantsPlay = false;
        if (prepared && player.isPlaying()) player.pause();
        abandonFocus(); emit(interrupted ? "interrupted" : "pause");
    }
    private void start() {
        if (prepared && wantsPlay && !seeking && !player.isPlaying()) {
            if (!audioPolicy()) { pause(true); return; }
            player.start(); emit("playing");
            worker.removeCallbacks(tick); worker.postDelayed(tick, 220);
        }
    }
    private void seek() {
        if (!prepared || pendingSeek < 0 || seeking) return;
        long position = pendingSeek;
        pendingSeek = -1; seeking = true;
        player.seekTo(position, MediaPlayer.SEEK_CLOSEST);
    }
    private final Runnable tick = new Runnable() {
        public void run() {
            if (!prepared || !wantsPlay) return;
            emit("timeupdate");
            worker.postDelayed(this, 220);
        }
    };
    private void emit(String event) {
        JavaScriptReplyProxy recipient = page;
        if (recipient == null) return;
        try {
            JSONObject result = new JSONObject().put("type","mixed-audio").put("event",event).put("generation",generation)
                    .put("position",prepared ? player.getCurrentPosition() : 0).put("duration",prepared ? player.getDuration() : 0)
                    .put("buffered",buffered).put("running",prepared && wantsPlay && !seeking && !buffering && player.isPlaying());
            owner.runOnUiThread(() -> { try { recipient.postMessage(result.toString()); } catch (IllegalStateException ignored) {} });
        } catch (JSONException | IllegalStateException ignored) {}
    }
    private void fail() { prepared = false; emit("error"); reset(); }
    private void reset() {
        worker.removeCallbacks(tick);
        abandonFocus();
        prepared = wantsPlay = seeking = buffering = false;
        pendingSeek = -1; buffered = 0;
        if (player != null) { player.release(); player = null; }
        page = null;
    }
    void clear() { worker.post(this::reset); }
    void close() { worker.post(() -> { reset(); thread.quitSafely(); }); }
}
