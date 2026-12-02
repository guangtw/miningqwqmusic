package cn.miningqwq.music;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.IOException;

/** Opt-in experiment using the same PCM engine compiled into the main source set. */
public final class ProbePlaybackService extends Service {
    private static final String TAG = "MiningPcmProbe";
    private final Handler main = new Handler(Looper.getMainLooper());
    private NativePcmPlayer player;
    private MediaSession session;
    private Notification.Builder notice;
    private int index;
    private boolean paused;
    private final Runnable progress = new Runnable() {
        @Override public void run() { state(); main.postDelayed(this, 500); }
    };
    @Override public void onCreate() {
        super.onCreate();
        getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(TAG, "端侧 Mining 实验", NotificationManager.IMPORTANCE_LOW));
        session = new MediaSession(this, TAG);
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { pause(false); }
            @Override public void onPause() { pause(true); }
            @Override public void onSeekTo(long ms) { player.seek(ms); state(); }
            @Override public void onSkipToNext() { select((index + 1) % 3); }
            @Override public void onStop() { stopSelf(); }
        });
        session.setActive(true);
        notice = new Notification.Builder(this, TAG).setSmallIcon(android.R.drawable.ic_media_play)
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()));
        player = new NativePcmPlayer(new NativePcmPlayer.Listener() {
            @Override public void onRoute(String route) { showRoute(route); }
            @Override public void onEnded() { if (index == 2) stopSelf(); else select(index + 1); }
            @Override public void onError(String message) { Log.e(TAG, message); showRoute("播放失败: " + message); }
        });
        main.post(progress);
    }
    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String action = intent == null ? null : intent.getAction();
        if ("stop".equals(action)) { stopSelf(); return START_NOT_STICKY; }
        startForeground(281, notice.setContentTitle("端侧 Mining 实验").build());
        if ("pause".equals(action)) pause(!paused);
        else if ("seek".equals(action)) player.seek(5000);
        else if ("next".equals(action)) select((index + 1) % 3);
        else select(0);
        return START_NOT_STICKY;
    }
    private void pause(boolean value) { paused = value; player.pause(value); state(); }
    private void state() {
        if (player == null) return;
        session.setPlaybackState(new PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY |
                PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SEEK_TO |
                PlaybackState.ACTION_STOP).setState(paused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING,
                player.positionMs(), paused ? 0 : 1).build());
    }
    private void select(int song) {
        index = song; paused = false;
        session.setMetadata(new MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "测试录音 " + (201 + song))
                .putLong(MediaMetadata.METADATA_KEY_DURATION, 10002).build());
        final String asset = (201 + song) + ".flac";
        player.start(extractor -> {
            try (AssetFileDescriptor fd = getAssets().openFd(asset)) {
                extractor.setDataSource(fd.getFileDescriptor(), fd.getStartOffset(), fd.getLength());
            }
        }, this::stage);
        state();
    }
    @android.annotation.SuppressLint("NotificationPermission")
    private void showRoute(String route) {
        getSystemService(NotificationManager.class).notify(281,
                notice.setContentTitle("测试录音 " + (201 + index)).setContentText(route).build());
    }
    private FrozenStage stage() throws IOException {
        float[][] banks = new float[3][];
        try (DataInputStream input = new DataInputStream(new BufferedInputStream(getAssets().open("kernels.bin")))) {
            for (int i = 0; i < 3; i++) {
                int count = Integer.reverseBytes(input.readInt());
                if (count != (i == 2 ? 2546 : 1825)) throw new IOException("Invalid kernel length");
                banks[i] = new float[count];
                for (int j = 0; j < count; j++) banks[i][j] = Float.intBitsToFloat(Integer.reverseBytes(input.readInt()));
            }
        }
        return new FrozenStage(banks);
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onDestroy() {
        main.removeCallbacksAndMessages(null); player.close(); session.release();
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy();
    }
}
