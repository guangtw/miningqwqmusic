package cn.miningqwq.music;

import java.io.IOException;
import java.util.Arrays;
import java.util.concurrent.ArrayBlockingQueue;

/** The decoder never waits for cache I/O. Dropping a capture leaves playback alone. */
final class PlayedPcmCapture {
    private static final float[] END = new float[0];
    private final ArrayBlockingQueue<float[]> blocks = new ArrayBlockingQueue<>(64);
    private volatile boolean interrupted;
    private boolean done;
    final Thread writer;

    PlayedPcmCapture(WetTrackCache.Write write, java.util.function.BooleanSupplier authorized) {
        writer = new Thread(() -> {
            try (WetTrackCache.Write output = write) {
                for (;;) {
                    float[] block = blocks.take();
                    if (interrupted) return;
                    if (block == END) {
                        if (authorized.getAsBoolean()) output.finish();
                        return;
                    }
                    output.append(block, block.length);
                }
            } catch (IOException | RuntimeException ignored) {
                interrupted = true;
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
            }
        }, "MiningPlaybackCache");
        writer.start();
    }
    void append(float[] block, int samples) {
        if (!interrupted && !done && !blocks.offer(Arrays.copyOf(block, samples))) abort();
    }
    void finish() {
        if (done) return;
        if (!blocks.offer(END)) { abort(); return; }
        done = true;
    }
    void abort() {
        if (done) return;
        done = true;
        interrupted = true;
        blocks.clear();
        blocks.offer(END);
    }
}
