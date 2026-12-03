package cn.miningqwq.music;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.Looper;
import java.io.FileDescriptor;
import java.io.IOException;
import java.net.URI;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** One output owner. Caller supplies an already authorized source and owns focus/lifetime. */
public final class NativePcmPlayer implements AutoCloseable {
    /** Called on the worker; descriptor must remain valid until setDataSource returns. */
    public interface Source { void open(MediaExtractor extractor) throws IOException; }
    public interface StageFactory { FrozenStage create() throws Exception; }
    public interface Listener {
        void onRoute(String route);
        void onEnded();
        void onError(String message);
    }
    public static Source file(FileDescriptor fd, long offset, long length) {
        if (fd == null || offset < 0 || length <= 0) throw new IllegalArgumentException("Invalid file descriptor range");
        return extractor -> extractor.setDataSource(fd, offset, length);
    }
    /** The caller is responsible for authorization, URL expiry and redirect policy. */
    public static Source https(String url) {
        URI uri = URI.create(url);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null)
            throw new IllegalArgumentException("Expected HTTPS media URL");
        return extractor -> extractor.setDataSource(url);
    }

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService loader = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private volatile int generation;
    private volatile boolean paused, closed;
    private volatile long cursor;
    private volatile boolean hasOutput;
    private volatile String outputLevel = "";
    String outputLevel() { return outputLevel; }
    private volatile AudioTrack currentTrack;
    private float volume = 1;
    private boolean useEq;
    private Source source;
    private StageFactory factory;

    public NativePcmPlayer(Listener listener) { this.listener = listener; }
    public synchronized void start(Source source, StageFactory mining) {
        start(source, mining, 0, 1);
    }
    synchronized void start(Source source, StageFactory mining, long position, float volume) {
        start(source, mining, position, volume, false);
    }
    synchronized void start(Source source, StageFactory mining, long position, float volume, boolean eq) {
        useEq = eq;
        if (closed || source == null) throw new IllegalStateException("Player closed or no source");
        this.volume = volume;
        this.source = source; this.factory = mining; paused = false;
        launch(position);
    }
    public synchronized void seek(long positionMs) {
        if (closed || source == null) return;
        launch(Math.max(0, Math.min(positionMs, Long.MAX_VALUE / 1000)));
    }
    private void launch(long position) {
        int ticket = ++generation;
        silenceCurrent();
        cursor = position;
        hasOutput = false;
        outputLevel = "";
        Source chosen = source; StageFactory stage = factory;
        boolean eq = useEq;
        worker.execute(() -> run(chosen, stage, ticket, position, eq));
    }
    public synchronized void pause(boolean value) {
        paused = value;
        if (value) {
            AudioTrack track = currentTrack;
            if (track != null) try { track.pause(); } catch (IllegalStateException ignored) {}
        }
    }
    private void silenceCurrent() {
        AudioTrack track = currentTrack;
        if (track != null) try { track.pause(); track.flush(); } catch (IllegalStateException ignored) {}
    }
    public boolean hasOutput() { return hasOutput; }
    public long positionMs() { return cursor; }
    public synchronized void stop() { ++generation; silenceCurrent(); source = null; cursor = 0; }
    @Override public synchronized void close() {
        if (closed) return;
        closed = true; stop(); worker.shutdownNow(); loader.shutdownNow();
    }
    private boolean active(int ticket) { return !closed && ticket == generation && !Thread.currentThread().isInterrupted(); }
    private void post(int ticket, Runnable action) { main.post(() -> { if (active(ticket)) action.run(); }); }
    private void route(int ticket, String route) { if (listener != null) post(ticket, () -> listener.onRoute(route)); }
    private void run(Source source, StageFactory stageFactory, int ticket, long startMs, boolean eq) {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec codec = null;
        AudioTrack track = null;
        Future<FrozenStage> pending = null;
        PcmFormat.HeadCounter head = new PcmFormat.HeadCounter();
        MemberPlaybackSource member = source instanceof MemberPlaybackSource ? (MemberPlaybackSource)source : null;
        final StageFactory requestedStage = stageFactory;
        PlayedPcmCapture capture = null;
        long nextAccountCheck = 0;
        try {
            if (!active(ticket)) return;
            source.open(extractor);
            synchronized (this) {
                if (!active(ticket)) return;
                outputLevel = member == null ? "" : member.playbackLevel();
            }
            boolean replay = member != null && member.isReplay();
            if (replay) { stageFactory = null; head.expectMining(1); }
            int selected = -1;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                String mime = extractor.getTrackFormat(i).getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) { selected = i; break; }
            }
            if (selected < 0) throw new IOException("No audio track");
            extractor.selectTrack(selected);
            MediaFormat format = extractor.getTrackFormat(selected);
            long expectedFrames = format.containsKey(MediaFormat.KEY_DURATION)
                    ? Math.round(format.getLong(MediaFormat.KEY_DURATION) * .048) + FrozenStage.LATENCY : 0;
            if (startMs > 0) extractor.seekTo(startMs * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            codec.configure(format, null, null, 0); codec.start();
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            PcmFormat pcm = null, outputFormat = null;
            Stereo48k resampler = null;
            float[] decoded = new float[768], block = decoded, dry = new float[768];
            FrozenStage stage = null;
            StreamEq equalizer = null;
            boolean inputEnd = false, outputEnd = false, submitted = false;
            int warm = 0;
            long written = 0, clockBase = startMs;
            boolean foundStart = false, reportedEq = false;
            route(ticket, "dry");
            while (active(ticket) && !outputEnd) {
                if (replay && android.os.SystemClock.elapsedRealtime() >= nextAccountCheck) {
                    if (!member.authorizedNow()) throw new IOException("Playback authorization changed");
                    nextAccountCheck = android.os.SystemClock.elapsedRealtime() + 1000;
                }
                if (track != null && !ready(track, ticket, clockBase, written, outputFormat, head)) continue;
                if (track == null && paused) { Thread.sleep(10); continue; }
                if (!inputEnd) {
                    int slot = codec.dequeueInputBuffer(1000);
                    if (slot >= 0) {
                        ByteBuffer input = codec.getInputBuffer(slot);
                        if (input == null) throw new IOException("Missing decoder input");
                        input.clear();
                        int size = extractor.readSampleData(input, 0);
                        inputEnd = size < 0;
                        codec.queueInputBuffer(slot, 0, Math.max(0, size), inputEnd ? 0 : extractor.getSampleTime(),
                                inputEnd ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0);
                        if (!inputEnd) extractor.advance();
                    }
                }
                int slot = codec.dequeueOutputBuffer(info, 1000);
                if (slot == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    if (track != null) throw new IOException("Midstream format change not supported");
                    MediaFormat out = codec.getOutputFormat();
                    int encoding = out.containsKey(MediaFormat.KEY_PCM_ENCODING) ? out.getInteger(MediaFormat.KEY_PCM_ENCODING) : PcmFormat.PCM_16;
                    pcm = new PcmFormat(out.getInteger(MediaFormat.KEY_SAMPLE_RATE), out.getInteger(MediaFormat.KEY_CHANNEL_COUNT), encoding);
                    outputFormat = pcm;
                    if ((eq || stageFactory != null) && pcm.supportsMining() && pcm.rate != FrozenStage.RATE) {
                        resampler = new Stereo48k(pcm.rate);
                        block = new float[resampler.maxSamples(decoded.length / 2)];
                        dry = new float[block.length];
                        outputFormat = new PcmFormat(FrozenStage.RATE, 2, PcmFormat.PCM_FLOAT);
                    }
                    if (eq && pcm.channels == 2) equalizer = new StreamEq(outputFormat.rate);
                    int mask = pcm.channels == 1 ? AudioFormat.CHANNEL_OUT_MONO : AudioFormat.CHANNEL_OUT_STEREO;
                    int min = AudioTrack.getMinBufferSize(outputFormat.rate, mask, AudioFormat.ENCODING_PCM_FLOAT);
                    if (min <= 0) throw new IOException("Unsupported output format");
                    track = new AudioTrack.Builder().setAudioFormat(new AudioFormat.Builder().setSampleRate(outputFormat.rate)
                            .setChannelMask(mask).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).build())
                            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                            .setBufferSizeInBytes(Math.max(min, 8192)).setTransferMode(AudioTrack.MODE_STREAM).build();
                    if (track.getState() != AudioTrack.STATE_INITIALIZED) throw new IOException("AudioTrack initialization failed");
                    synchronized (this) {
                        if (!active(ticket)) return;
                        track.setVolume(volume);
                        currentTrack = track;
                    }
                    if (!eq && member != null && startMs == 0 && volume > 0 && stageFactory != null && pcm.supportsMining() && expectedFrames > 0) {
                        try {
                            WetTrackCache.Write writer = member.beginCapture(expectedFrames);
                            if (writer != null) capture = new PlayedPcmCapture(writer, member::mayPublish);
                        } catch (IOException | RuntimeException ignored) { /* Continue streaming. */ }
                    }
                    if (stageFactory != null && !pcm.supportsMining()) route(ticket, "dry-format-fallback");
                }
                if (slot < 0) continue;
                try {
                    outputEnd = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    if (info.size == 0) continue;
                    if (pcm == null || track == null || info.size % pcm.bytesPerFrame != 0) throw new IOException("Invalid decoder output");
                    ByteBuffer bytes = codec.getOutputBuffer(slot);
                    if (bytes == null) throw new IOException("Missing decoder output");
                    bytes.position(info.offset); bytes.limit(info.offset + info.size);
                    int skip = pcm.skipFrames(startMs * 1000, info.presentationTimeUs, info.size / pcm.bytesPerFrame);
                    bytes.position(bytes.position() + skip * pcm.bytesPerFrame);
                    if (!foundStart && bytes.remaining() >= pcm.bytesPerFrame) {
                        clockBase = Math.max(startMs, (info.presentationTimeUs + skip * 1_000_000L / pcm.rate) / 1000);
                        foundStart = true;
                    }
                    while (active(ticket) && bytes.remaining() >= pcm.bytesPerFrame) {
                        if (!ready(track, ticket, clockBase, written, outputFormat, head)) continue;
                        int samples = pcm.readFloats(bytes, decoded);
                        if (resampler != null) samples = resampler.convert(decoded, samples, block);
                        if (samples == 0) continue;
                        int frames = samples / pcm.channels;
                        if (pending != null && pending.isDone()) {
                            try { stage = pending.get(); if (stage == null && equalizer == null) route(ticket, "dry-mining-unavailable"); }
                            catch (Exception failure) { if (equalizer == null) route(ticket, "dry-mining-unavailable"); }
                            pending = null;
                        }
                        if (stage != null) {
                            int transitionFrames = 1680;
                            boolean transition = warm < FrozenStage.LATENCY + transitionFrames;
                            if (transition) System.arraycopy(block, 0, dry, 0, samples);
                            stage.process(block, frames, equalizer);
                            if (transition) {
                                for (int f = 0; f < frames; f++) {
                                    float wet = Math.max(0, Math.min(1, (warm + f - FrozenStage.LATENCY) / (float)transitionFrames));
                                    for (int ch = 0; ch < 2; ch++) { int i = 2*f+ch; block[i] = dry[i] + wet * (block[i]-dry[i]); }
                                }
                                // Rendering and writing can lead the output head by several buffers.
                                if (warm == 0) head.expectMining(written + FrozenStage.LATENCY + transitionFrames + 1);
                                warm += frames;
                            }
                        }
                        if (stage == null && equalizer != null) equalizer.process(block, frames);
                        PcmWriteCursor writing = new PcmWriteCursor(samples, pcm.channels);
                        while (active(ticket) && !writing.done()) {
                            if (!ready(track, ticket, clockBase, written, outputFormat, head)) continue;
                            int n = track.write(block, writing.offset(), writing.remaining(), AudioTrack.WRITE_NON_BLOCKING);
                            int framesWritten = writing.accept(n);
                            if (n == 0) { Thread.sleep(5); continue; }
                            written += framesWritten;
                            update(track, ticket, clockBase, written, outputFormat, head);
                            if (!reportedEq && equalizer != null && hasOutput && !head.playedMining) {
                                route(ticket, "eq");
                                reportedEq = true;
                            }
                            if (!submitted && stageFactory != null && pcm.supportsMining()) {
                                submitted = true;
                                pending = loader.submit(requestedStage::create);
                            }
                        }
                        if (capture != null && writing.done()) capture.append(block, samples);
                    }
                } finally { codec.releaseOutputBuffer(slot, false); }
            }
            // Flush delayed DSP samples before draining hardware output.
            int tail = stage == null ? 0 : FrozenStage.LATENCY;
            while (active(ticket) && tail > 0) {
                if (!ready(track, ticket, clockBase, written, outputFormat, head)) continue;
                Arrays.fill(block, 0); int frames = Math.min(tail, block.length / 2);
                stage.process(block, frames, equalizer);
                PcmWriteCursor writing = new PcmWriteCursor(frames * 2, 2);
                while (active(ticket) && !writing.done()) {
                    if (!ready(track, ticket, clockBase, written, outputFormat, head)) continue;
                    int n = track.write(block, writing.offset(), writing.remaining(), AudioTrack.WRITE_NON_BLOCKING);
                    int framesWritten = writing.accept(n);
                    if (n == 0) { Thread.sleep(5); continue; }
                    written += framesWritten;
                }
                if (capture != null && writing.done()) capture.append(block, frames * 2);
                tail -= frames;
            }
            while (active(ticket) && track != null && head.update(track.getPlaybackHeadPosition()) < written) {
                if (ready(track, ticket, clockBase, written, outputFormat, head)) Thread.sleep(5);
            }
            if (active(ticket)) {
                if (track != null) update(track, ticket, clockBase, written, outputFormat, head);
                if (capture != null && stage != null && head.playedMining && written == expectedFrames && member.inputComplete())
                    capture.finish();
                if (listener != null) post(ticket, listener::onEnded);
            }
        } catch (Exception error) {
            if (active(ticket) && member != null && member.isReplay() && member.authorizedNow()) {
                try {
                    Source fallback = member.streamFallback();
                    long resume = Math.max(startMs, cursor);
                    worker.execute(() -> run(fallback, requestedStage, ticket, resume, eq));
                    return;
                } catch (IOException | RuntimeException unavailable) { /* Report the original failure. */ }
            }
            if (active(ticket) && listener != null) post(ticket, () -> listener.onError(error.getClass().getSimpleName()));
        } finally {
            if (capture != null) capture.abort();
            if (pending != null) pending.cancel(true);
            if (currentTrack == track) currentTrack = null;
            if (track != null) { try { track.pause(); track.flush(); } catch (IllegalStateException ignored) {} track.release(); }
            if (codec != null) { try { codec.stop(); } catch (IllegalStateException ignored) {} codec.release(); }
            extractor.release();
        }
    }
    private synchronized void update(AudioTrack track, int ticket, long start, long written, PcmFormat pcm, PcmFormat.HeadCounter head) {
        if (active(ticket)) {
            long played = head.update(track.getPlaybackHeadPosition());
            if (Math.min(played, written) > 0) hasOutput = true;
            if (head.reachedMining(Math.min(played, written))) route(ticket, "mining");
            cursor = pcm.positionMs(start, played, written);
        }
    }
    private boolean ready(AudioTrack track, int ticket, long start, long written, PcmFormat pcm, PcmFormat.HeadCounter head) throws InterruptedException {
        synchronized (this) {
            if (!active(ticket)) return false;
            update(track, ticket, start, written, pcm, head);
            if (!paused) {
                if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) track.play();
                return true;
            }
            if (track.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) track.pause();
        }
        Thread.sleep(10);
        return false;
    }
}
