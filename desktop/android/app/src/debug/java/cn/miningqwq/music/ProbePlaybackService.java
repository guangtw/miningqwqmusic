package cn.miningqwq.music;

import android.app.*;
import android.content.*;
import android.content.res.AssetFileDescriptor;
import android.media.*;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.*;
import android.util.Log;
import java.io.*;
import java.nio.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** Debug-only PCM owner. Accepts only the three packaged synthetic recordings. */
public final class ProbePlaybackService extends Service {
    private static final String TAG = "MiningPcmProbe";
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService loader = Executors.newSingleThreadExecutor();
    private volatile int generation;
    private volatile boolean paused;
    private volatile long cursor;
    private int index;
    private MediaSession session;
    private Notification.Builder notice;
    private final Handler main = new Handler(Looper.getMainLooper());

    @Override public void onCreate() {
        super.onCreate();
        var notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel(TAG, "端侧 Mining 实验", NotificationManager.IMPORTANCE_LOW));
        session = new MediaSession(this, TAG);
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { pause(false); }
            @Override public void onPause() { pause(true); }
            @Override public void onSeekTo(long ms) { select(index, ms); }
            @Override public void onSkipToNext() { select((index + 1) % 3, 0); }
            @Override public void onStop() { stopSelf(); }
        });
        session.setActive(true);
        notice = new Notification.Builder(this, TAG).setSmallIcon(android.R.drawable.ic_media_play)
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()));
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String action = intent == null ? null : intent.getAction();
        if ("stop".equals(action)) { stopSelf(); return START_NOT_STICKY; }
        startForeground(281, notice.setContentTitle("端侧 Mining 实验").build());
        if ("pause".equals(action)) pause(!paused);
        else if ("seek".equals(action)) select(index, 5000);
        else if ("next".equals(action)) select((index + 1) % 3, 0);
        else { paused = false; select(0, 0); }
        return START_NOT_STICKY;
    }

    private void pause(boolean value) {
        paused = value;
        state();
    }

    private void state() {
        session.setPlaybackState(new PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY |
                PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SEEK_TO |
                PlaybackState.ACTION_STOP).setState(paused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING,
                cursor, paused ? 0 : 1).build());
    }

    private void select(int song, long position) {
        final int ticket = ++generation;
        index = song;
        cursor = Math.max(0, Math.min(position, 9950));
        final long start = cursor;
        session.setMetadata(new MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "测试录音 " + (201 + song))
                .putLong(MediaMetadata.METADATA_KEY_DURATION, 10002).build());
        state();
        showRoute(ticket, "原声 · 正在准备 Mining");
        worker.execute(() -> {
            try {
                playFixture(song, ticket, start);
                main.post(() -> {
                    if (generation != ticket) return;
                    if (song == 2) stopSelf(); else select(song + 1, 0);
                });
            } catch (Exception error) {
                Log.e(TAG, "PCM probe failed", error);
                main.post(() -> { if (generation == ticket) stopSelf(); });
            }
        });
    }

    // MediaSession notifications are exempt from Android 13 notification permission.
    @android.annotation.SuppressLint("NotificationPermission")
    private void showRoute(int ticket, String route) {
        main.post(() -> {
            if (generation == ticket) getSystemService(NotificationManager.class).notify(281,
                    notice.setContentTitle("测试录音 " + (201 + index)).setContentText(route).build());
        });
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

    private void playFixture(int song, int ticket, long start) throws Exception {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec codec = null;
        AudioTrack track = null;
        Future<FrozenStage> pending = null;
        try (AssetFileDescriptor fd = getAssets().openFd((201 + song) + ".flac")) {
            extractor.setDataSource(fd.getFileDescriptor(), fd.getStartOffset(), fd.getLength());
            extractor.selectTrack(0);
            MediaFormat format = extractor.getTrackFormat(0);
            if (start > 0) extractor.seekTo(start * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            codec.configure(format, null, null, 0);
            codec.start();
            var audioFormat = new AudioFormat.Builder().setSampleRate(FrozenStage.RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).build();
            int minBytes = AudioTrack.getMinBufferSize(FrozenStage.RATE, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_FLOAT);
            track = new AudioTrack.Builder().setAudioFormat(audioFormat).setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                    .setBufferSizeInBytes(Math.max(minBytes, 8192)).setTransferMode(AudioTrack.MODE_STREAM).build();
            var info = new MediaCodec.BufferInfo();
            float[] block = new float[768];
            float[] dry = new float[block.length];
            int warmFrames = 0;
            FrozenStage stage = null;
            boolean inputEnd = false, outputEnd = false;
            long written = 0;
            while (generation == ticket && !outputEnd) {
                if (!canWrite(track)) continue;
                if (!inputEnd) {
                    int slot = codec.dequeueInputBuffer(1000);
                    if (slot >= 0) {
                        int size = extractor.readSampleData(codec.getInputBuffer(slot), 0);
                        inputEnd = size < 0;
                        codec.queueInputBuffer(slot, 0, Math.max(0, size), inputEnd ? 0 : extractor.getSampleTime(),
                                inputEnd ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0);
                        if (!inputEnd) extractor.advance();
                    }
                }
                int slot = codec.dequeueOutputBuffer(info, 1000);
                if (slot == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat out = codec.getOutputFormat();
                    if (out.getInteger(MediaFormat.KEY_SAMPLE_RATE) != FrozenStage.RATE ||
                            out.getInteger(MediaFormat.KEY_CHANNEL_COUNT) != 2 ||
                            (out.containsKey(MediaFormat.KEY_PCM_ENCODING) ? out.getInteger(MediaFormat.KEY_PCM_ENCODING)
                                    : AudioFormat.ENCODING_PCM_16BIT) != AudioFormat.ENCODING_PCM_16BIT)
                        throw new IOException("Probe requires stereo 48 kHz PCM16");
                }
                if (slot < 0) continue;
                outputEnd = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if (info.size > 0) {
                    ByteBuffer bytes = codec.getOutputBuffer(slot).order(ByteOrder.nativeOrder());
                    int skipped = (int) Math.min(info.size / 4, Math.max(0L, (start * 1000 - info.presentationTimeUs) * 48 / 1000));
                    bytes.position(info.offset + 4 * skipped);
                    bytes.limit(info.offset + info.size);
                    while (generation == ticket && bytes.remaining() >= 4) {
                        if (!canWrite(track)) continue;
                        int count = Math.min(block.length / 2, bytes.remaining() / 4);
                        for (int i = 0; i < count * 2; i++) block[i] = bytes.getShort() / 32768f;
                        if (pending != null && pending.isDone()) {
                            try { stage = pending.get(); }
                            catch (java.util.concurrent.ExecutionException failure) {
                                showRoute(ticket, "Mining 不可用 · 继续原声");
                            }
                            pending = null;
                        }
                        if (stage != null) {
                            boolean transition = warmFrames < FrozenStage.LATENCY + 1680;
                            if (transition) System.arraycopy(block, 0, dry, 0, 2 * count);
                            stage.process(block, count);
                            if (transition) {
                                for (int f = 0; f < count; f++) {
                                    float wet = Math.max(0f, Math.min(1f, (warmFrames + f - FrozenStage.LATENCY) / 1680f));
                                    for (int ch = 0; ch < 2; ch++) {
                                        int i = 2 * f + ch;
                                        block[i] = dry[i] + wet * (block[i] - dry[i]);
                                    }
                                }
                                warmFrames += count;
                                if (warmFrames >= FrozenStage.LATENCY + 1680) showRoute(ticket, "Mining · EQ 关闭");
                            }
                        }
                        write(track, block, count);
                        if (written == 0) pending = loader.submit(this::stage);
                        written += count;
                        cursor = start + Integer.toUnsignedLong(track.getPlaybackHeadPosition()) * 1000 / FrozenStage.RATE;
                    }
                }
                codec.releaseOutputBuffer(slot, false);
            }
            // Drain the delay line and the OS queue before handing off natural end.
            int tail = FrozenStage.LATENCY;
            while (stage != null && generation == ticket && tail > 0) {
                if (!canWrite(track)) continue;
                java.util.Arrays.fill(block, 0);
                int n = Math.min(tail, block.length / 2);
                stage.process(block, n); write(track, block, n); written += n; tail -= n;
            }
            while (generation == ticket && Integer.toUnsignedLong(track.getPlaybackHeadPosition()) < written) {
                canWrite(track); Thread.sleep(5);
            }
        } finally {
            if (pending != null) pending.cancel(true);
            if (track != null) track.release();
            if (codec != null) codec.release();
            extractor.release();
        }
    }

    private boolean canWrite(AudioTrack track) throws InterruptedException {
        if (paused) {
            if (track.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) track.pause();
            Thread.sleep(5);
            return false;
        }
        if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) track.play();
        return true;
    }

    private static void write(AudioTrack track, float[] block, int frames) throws IOException {
        for (int at = 0; at < frames * 2;) {
            int n = track.write(block, at, frames * 2 - at, AudioTrack.WRITE_BLOCKING);
            if (n <= 0) throw new IOException("AudioTrack.write returned " + n);
            at += n;
        }
    }

    @Override public android.os.IBinder onBind(Intent intent) { return null; }
    @Override public void onDestroy() {
        ++generation; worker.shutdownNow(); loader.shutdownNow(); session.release(); stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
