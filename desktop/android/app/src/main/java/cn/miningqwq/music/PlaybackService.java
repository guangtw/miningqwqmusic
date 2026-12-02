package cn.miningqwq.music;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadata;
import android.media.AudioManager;
import android.media.AudioFocusRequest;
import android.media.AudioAttributes;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Binder;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;

import org.json.JSONObject;
import org.json.JSONArray;
import org.json.JSONException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** Foreground service for WebView controls or a service-owned member playback queue. */
public final class PlaybackService extends Service {
    interface Commands {
        void send(String action, long position);
        default void output(long request, String route, String level) {}
    }
    final class LocalBinder extends Binder { PlaybackService service() { return PlaybackService.this; } }

    private static final String CHANNEL = "playback";
    private static final int CARD = 100;
    private static final long ACTIONS = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
            | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT
            | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final LocalBinder binder = new LocalBinder();
    private MediaSession session;
    private NotificationManager notifications;
    private PendingIntent openApp;
    private JSONObject track;
    private Bitmap artwork;
    private Commands commands;
    private boolean foreground, starting;
    private int state;
    private final NativeQueue queue = new NativeQueue();
    interface Sources { NativePcmPlayer.Source member(String id, String quality, String mode) throws IOException; }
    Sources sources = MemberPlaybackSource::new;
    interface Lyrics { NativeLyricTimeline load(String id) throws IOException, JSONException; }
    Lyrics lyrics = MemberPlaybackSource::loadLyrics;
    private final ExecutorService lyricWorker = Executors.newSingleThreadExecutor();
    private Future<?> lyricRequest;
    private long lyricSelection;
    private NativeLyricTimeline timeline = NativeLyricTimeline.EMPTY;
    MediaSession.Token sessionToken() { return session.getSessionToken(); }
    private NativePcmPlayer pcm;
    private NativeOfflineAudio playbackCache;
    private AudioManager audio;
    private AudioFocusRequest focus;
    private String repeat = "order";
    private float nativeVolume = 1;
    private long initialPosition, handoffId;
    private String reportedRoute = "", reportedLevel = "";
    private boolean completed;
    private boolean advance(boolean natural) {
        if (natural && repeat.equals("one")) return queue.current() != null;
        if (repeat.equals("shuffle")) return queue.shuffle();
        if (queue.next()) return true;
        return (!natural || repeat.equals("loop")) && queue.first();
    }
    private boolean heldFocus, resumeOnGain, mining, eq, ordinaryRecorded;
    private String lastError = "";
    private long previousHead = -1, lastHeadAdvance;
    private String quality, mode, route = "dry", nativeStatus = "idle";
    private final Runnable nativeTick = new Runnable() {
        @Override public void run() {
            if (queue.current() == null) return;
            if (!mining && !ordinaryRecorded && pcm.hasOutput()) {
                ordinaryRecorded = true;
                playbackCache.ordinaryOutput(queue.current().id);
            }
            String level = pcm.outputLevel();
            if (pcm.hasOutput() && (!route.equals(reportedRoute) || !level.equals(reportedLevel))) {
                reportedRoute = route;
                reportedLevel = level;
                if (commands != null && handoffId > 0) commands.output(handoffId, route, level);
            }
            publishNative();
            if (!queue.paused()) handler.postDelayed(this, 500);
        }
    };
    private final Runnable demote = () -> {
        if (foreground) stopForeground(STOP_FOREGROUND_DETACH);
        foreground = false;
        stopSelf();
    };

    @Override public void onCreate() {
        super.onCreate();
        playbackCache = new NativeOfflineAudio(this);
        sources = (id, level, unblock) -> new MemberPlaybackSource(id, level, unblock, mining && !eq ? playbackCache : null);
        audio = getSystemService(AudioManager.class);
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                .setOnAudioFocusChangeListener(this::focusChanged, handler).setWillPauseWhenDucked(true).build();
        pcm = new NativePcmPlayer(new NativePcmPlayer.Listener() {
            @Override public void onRoute(String value) {
                route = value;
                if ("mining".equals(value) && queue.current() != null)
                    playbackCache.renderedInService(queue.current().id);
                publishNative();
            }
            @Override public void onEnded() {
                if (advance(true)) startSelected();
                else {
                    completed = true;
                    nativeCommand("pause", 0);
                }
            }
            @Override public void onError(String reason) { lastError = reason; stopNative(); }
        });
        notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "音乐播放", NotificationManager.IMPORTANCE_LOW));
        openApp = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE);
        session = new MediaSession(this, "MiningQwQMusic");
        session.setSessionActivity(openApp);
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { command("play", 0); }
            @Override public void onPause() { command("pause", 0); }
            @Override public void onSkipToPrevious() { command("previous", 0); }
            @Override public void onSkipToNext() { command("next", 0); }
            @Override public void onSeekTo(long position) { command("seek", Math.max(0, position)); }
        });
    }

    void attach(Commands owner) { commands = owner; }

    void detach(Commands owner) {
        if (commands != owner) return;
        commands = null;
        if (queue.current() == null) clear();
    }

    void clear() {
        handler.removeCallbacks(demote);
        track = null;
        artwork = null;
        session.setActive(false);
        session.setMetadata(null);
        session.setPlaybackState(null);
        stopForeground(STOP_FOREGROUND_REMOVE);
        notifications.cancel(CARD);
        foreground = false;
        if (!starting) stopSelf();
    }

    void update(JSONObject snapshot) {
        if (queue.current() == null) updateSession(snapshot);
    }

    private void updateSession(JSONObject snapshot) {
        if (snapshot.optString("id").isEmpty()) { clear(); return; }
        boolean changed = track == null || !snapshot.optString("id").equals(track.optString("id"));
        boolean coverChanged = changed || !snapshot.optString("cover").equals(track.optString("cover"));
        boolean metadataChanged = coverChanged || snapshot.optLong("duration") != track.optLong("duration")
                || !snapshot.optString("lyric").equals(track.optString("lyric"))
                || !snapshot.optString("title").equals(track.optString("title"))
                || !snapshot.optString("artist").equals(track.optString("artist"))
                || !snapshot.optString("album").equals(track.optString("album"));
        if (coverChanged) artwork = null;
        track = snapshot;
        if (metadataChanged) metadata();
        int previous = state;
        switch (track.optString("status")) {
            case "playing": state = PlaybackState.STATE_PLAYING; break;
            case "buffering": state = PlaybackState.STATE_BUFFERING; break;
            default: state = PlaybackState.STATE_PAUSED;
        }
        session.setPlaybackState(new PlaybackState.Builder().setActions(ACTIONS)
                .setState(state, Math.max(0, track.optLong("position")), state == PlaybackState.STATE_PLAYING ? 1f : 0f).build());
        session.setActive(true);
        if (state != PlaybackState.STATE_PAUSED) {
            handler.removeCallbacks(demote);
            if (!foreground && !starting) {
                try {
                    startForegroundService(new Intent(this, PlaybackService.class));
                    starting = true;
                } catch (IllegalStateException denied) {
                    // Android may defer foreground promotion if playback started in the background.
                }
            }
        } else if (foreground && state != previous) {
            handler.postDelayed(demote, 60_000);
        }
        if ((foreground || state == PlaybackState.STATE_PAUSED) && (metadataChanged || previous != state))
            refreshCard();
    }

    void artwork(JSONObject message) {
        if (track == null || !track.optString("id").equals(message.optString("id"))) return;
        String data = message.optString("jpeg");
        if (data.length() > 160_000) return;
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            BitmapFactory.Options size = new BitmapFactory.Options();
            size.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, size);
            if (size.outWidth != 256 || size.outHeight != 256) return;
            artwork = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            metadata();
            if (foreground || state == PlaybackState.STATE_PAUSED) refreshCard();
        } catch (IllegalArgumentException ignored) { /* Invalid image data. */ }
    }

    private String subtitle() {
        if (track == null) return "";
        String artist = track.optString("artist");
        String lyric = track.optString("lyric");
        if (lyric.isEmpty()) return artist;
        return artist.isEmpty() ? lyric : artist + " · " + lyric;
    }

    private void metadata() {
        session.setMetadata(new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, track.optString("title"))
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, track.optString("title"))
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, subtitle())
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_DESCRIPTION, track.optString("album"))
                .putString(MediaMetadata.METADATA_KEY_ALBUM_ART_URI, track.optString("cover"))
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI, track.optString("cover"))
                .putString(MediaMetadata.METADATA_KEY_ARTIST, track.optString("artist"))
                .putString(MediaMetadata.METADATA_KEY_ALBUM, track.optString("album"))
                .putLong(MediaMetadata.METADATA_KEY_DURATION, track.optLong("duration"))
                .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artwork).build());
    }

    private void command(String action, long position) {
        if (queue.current() != null) {
            nativeCommand(action, position);
        } else if (commands != null && track != null) {
            commands.send(action, position);
        }
    }

    JSONObject nativeRequest(JSONObject request) throws JSONException, IOException {
        String action = request.getString("action");
        if ("member-take".equals(action)) {
            JSONObject cursor = nativeSnapshot().put("playing", queue.current() != null && !queue.paused());
            if (repeat.equals("shuffle")) cursor.put("history", new JSONArray(queue.shuffleHistory()));
            if (queue.current() != null) stopNative();
            return cursor;
        }
        boolean handoff = "member-start".equals(action);
        if (handoff || "replace".equals(action)) {
            if (!handoff && queue.generation() != request.getLong("generation")) throw new IllegalStateException("Stale queue");
            JSONArray tracks = request.getJSONArray("tracks");
            int selected = request.getInt("index");
            if (tracks.length() == 0 || tracks.length() > NativeQueue.MAX_TRACKS
                    || selected < 0 || selected >= tracks.length()) throw new IllegalArgumentException("Invalid queue");
            List<NativeQueue.Track> items = new ArrayList<>();
            String nextQuality = request.getString("quality"), nextMode = request.getString("mode");
            for (int i = 0; i < tracks.length(); i++) {
                JSONObject item = tracks.getJSONObject(i);
                NativeQueue.Track entry = new NativeQueue.Track(item.getString("id"), item.getString("title"), item.getLong("durationMs"),
                        item.optString("artist"), item.optString("album"), item.optString("cover"));
                NativeOfflineAudio.playbackEndpoint(entry.id, nextQuality, nextMode);
                items.add(entry);
            }
            long position = handoff ? request.getLong("position") : 0;
            double volume = handoff ? request.getDouble("volume") : 1;
            String playbackMode = handoff ? request.getString("repeat") : "order";
            if (position < 0 || position > 86400000 || !Double.isFinite(volume) || volume < 0 || volume > 1 ||
                    !("loop".equals(playbackMode) || "one".equals(playbackMode) || "order".equals(playbackMode) || "shuffle".equals(playbackMode)))
                throw new IllegalArgumentException("Invalid playback state");
            List<Integer> history = new ArrayList<>();
            JSONArray saved = request.optJSONArray("history");
            if (saved != null && "shuffle".equals(playbackMode)) {
                if (saved.length() > NativeQueue.MAX_TRACKS) throw new IllegalArgumentException("Invalid history");
                for (int i=0; i<saved.length(); i++) {
                    int index = saved.getInt(i);
                    if (index < 0 || index >= items.size()) throw new IllegalArgumentException("Invalid history index");
                    history.add(index);
                }
            }
            if (!gainFocus()) throw new IOException("Audio focus unavailable");
            handoffId = handoff ? request.optLong("handoff", 0) : 0;
            initialPosition = position; nativeVolume = (float)volume; repeat = playbackMode;
            lastError = "";
            quality = nextQuality;
            mode = nextMode;
            mining = request.optBoolean("mining");
            eq = request.optBoolean("eq");
            queue.replace(items, selected);
            queue.restoreHistory(history);
            startSelected(NativeLyricTimeline.fromTrack(request.optJSONObject("cardLyrics"), queue.current().id));
        } else if (!"state".equals(action)) {
            if (!queue.accepts(request.getLong("generation"))) throw new IllegalStateException("Stale transport");
            nativeCommand(action, request.optLong("position"));
        }
        return nativeSnapshot();
    }

    private boolean gainFocus() {
        heldFocus = heldFocus || audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        return heldFocus;
    }

    private void focusChanged(int change) {
        if (queue.current() == null) return;
        if (change == AudioManager.AUDIOFOCUS_GAIN) {
            if (resumeOnGain) nativeCommand("play", 0);
        } else {
            boolean resume = change != AudioManager.AUDIOFOCUS_LOSS && (!queue.paused() || resumeOnGain);
            nativeCommand("pause", 0);
            resumeOnGain = resume;
            if (change == AudioManager.AUDIOFOCUS_LOSS) heldFocus = false;
        }
    }

    private void nativeCommand(String action, long position) {
        resumeOnGain = false;
        NativeQueue.Track item = queue.current();
        if (item == null) return;
        switch (action) {
            case "stop": stopNative(); return;
            case "next": if (advance(false)) startSelected(); return;
            case "previous": if (repeat.equals("shuffle") ? queue.shufflePrevious() : queue.previous()) startSelected(); return;
            case "seek":
                completed = false;
                queue.seek();
                pcm.seek(Math.max(0, item.durationMs > 0 ? Math.min(position, item.durationMs) : position));
                resetClock();
                break;
            case "play":
                if (!gainFocus()) return;
                if (completed) { startSelected(); return; }
                queue.pause(false);
                pcm.pause(false);
                break;
            case "pause":
                queue.pause(true);
                pcm.pause(true);
                break;
            default: throw new IllegalArgumentException("Unknown transport action");
        }
        handler.removeCallbacks(nativeTick);
        nativeTick.run();
    }

    private void startSelected() { startSelected(NativeLyricTimeline.EMPTY); }

    private void startSelected(NativeLyricTimeline seed) {
        clearLyrics();
        timeline = seed;
        completed = false;
        reportedRoute = "";
        ordinaryRecorded = false;
        resumeOnGain = false;
        queue.pause(false);
        resetClock();
        try {
            pcm.start(sources.member(queue.current().id, quality, mode),
                    mining ? () -> StageAssets.load(getAssets()) : null, initialPosition, nativeVolume, eq);
            initialPosition = 0;
        } catch (IOException invalid) {
            stopNative();
            return;
        }
        if (timeline == NativeLyricTimeline.EMPTY) loadLyrics(queue.current().id);
        handler.removeCallbacks(nativeTick);
        nativeTick.run();
    }

    private void clearLyrics() {
        lyricSelection++;
        if (lyricRequest != null) lyricRequest.cancel(true);
        lyricRequest = null;
        timeline = NativeLyricTimeline.EMPTY;
    }

    private void loadLyrics(String id) {
        long selection = lyricSelection;
        lyricRequest = lyricWorker.submit(() -> {
            try {
                NativeLyricTimeline loaded = lyrics.load(id);
                handler.post(() -> {
                    if (selection != lyricSelection) return;
                    timeline = loaded;
                    publishNative();
                });
            } catch (IOException | JSONException ignored) { /* Lyrics are optional for playback. */ }
        });
    }

    private JSONObject nativeSnapshot() throws JSONException {
        NativeQueue.Track item = queue.current();
        long position = pcm.positionMs();
        return new JSONObject().put("artist", item == null ? "" : item.artist)
                .put("album", item == null ? "" : item.album).put("cover", item == null ? "" : item.cover)
                .put("lyric", timeline.at(position)).put("generation", queue.generation()).put("index", queue.index())
                .put("id", item == null ? "" : item.id).put("title", item == null ? "" : item.title)
                .put("duration", item == null ? 0 : item.durationMs).put("position", position).put("route", route)
                .put("error", lastError).put("status", item == null ? "idle" : queue.paused() ? "paused" : nativeStatus);
    }

    private void resetClock() {
        previousHead = -1;
        lastHeadAdvance = android.os.SystemClock.elapsedRealtime();
        nativeStatus = "buffering";
        route = "dry";
    }

    private void publishNative() {
        if (queue.current() == null) return;
        long now = android.os.SystemClock.elapsedRealtime();
        long head = pcm.positionMs();
        if (head != previousHead) lastHeadAdvance = now;
        previousHead = head;
        nativeStatus = pcm.hasOutput() && now - lastHeadAdvance < 750 ? "playing" : "buffering";
        try { updateSession(nativeSnapshot()); }
        catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private void stopNative() {
        clearLyrics();
        handler.removeCallbacks(nativeTick);
        pcm.stop();
        queue.stop();
        if (heldFocus) audio.abandonAudioFocusRequest(focus);
        heldFocus = resumeOnGain = false;
        route = "dry";
        clear();
    }

    private Notification.Action button(int icon, String label, String action) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        return new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, icon), label,
                PendingIntent.getService(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)).build();
    }

    // An active MediaSession's MediaStyle notification is exempt on Android 13+.
    @android.annotation.SuppressLint("NotificationPermission")
    private void refreshCard() { notifications.notify(CARD, card()); }

    private Notification card() {
        boolean paused = state == PlaybackState.STATE_PAUSED;
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(track == null ? "音乐播放" : track.optString("title"))
                .setContentText(subtitle())
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setLargeIcon(artwork).setOnlyAlertOnce(true).setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC).setContentIntent(openApp)
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2))
                .addAction(button(android.R.drawable.ic_media_previous, "上一首", "previous"))
                .addAction(paused ? button(android.R.drawable.ic_media_play, "播放", "play")
                        : button(android.R.drawable.ic_media_pause, "暂停", "pause"))
                .addAction(button(android.R.drawable.ic_media_next, "下一首", "next")).build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            command(intent.getAction(), 0);
            if (!foreground && !starting) stopSelf(startId);
        } else {
            starting = false;
            startForeground(CARD, card());
            foreground = true;
            if (track == null) clear();
            else if (state == PlaybackState.STATE_PAUSED) handler.postDelayed(demote, 60_000);
        }
        return START_NOT_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return binder; }
    @Override public void onDestroy() {
        clearLyrics();
        lyricWorker.shutdownNow();
        handler.removeCallbacksAndMessages(null);
        pcm.close();
        if (heldFocus) audio.abandonAudioFocusRequest(focus);
        session.release();
        notifications.cancel(CARD);
        super.onDestroy();
    }
}
