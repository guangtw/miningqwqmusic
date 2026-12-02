package cn.miningqwq.music;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Format handling shared by the Android output engine and host tests. */
final class PcmFormat {
    // AudioFormat's stable Android constants, kept independent of Android for local tests.
    static final int PCM_16 = 2, PCM_FLOAT = 4;
    final int rate, channels, encoding, bytesPerFrame;
    PcmFormat(int rate, int channels, int encoding) {
        if (rate < 8000 || rate > 192000 || (channels != 1 && channels != 2)
                || (encoding != PCM_16 && encoding != PCM_FLOAT))
            throw new IllegalArgumentException("Unsupported decoded PCM format");
        this.rate = rate; this.channels = channels; this.encoding = encoding;
        bytesPerFrame = channels * (encoding == PCM_16 ? 2 : 4);
    }
    boolean supportsMining() { return rate == 48000 && channels == 2; }
    int skipFrames(long targetUs, long bufferUs, int availableFrames) {
        if (targetUs <= bufferUs) return 0;
        long delta = targetUs - bufferUs;
        if (delta > (Long.MAX_VALUE - 999_999) / rate) return availableFrames;
        // Round up to avoid emitting a frame before the requested seek position.
        return (int)Math.min(availableFrames, (delta * rate + 999_999) / 1_000_000);
    }
    int readFloats(ByteBuffer input, float[] output) {
        input.order(ByteOrder.nativeOrder());
        int samples = Math.min(output.length, input.remaining() / (encoding == PCM_16 ? 2 : 4));
        samples -= samples % channels;
        for (int i = 0; i < samples; i++) output[i] = encoding == PCM_16 ? input.getShort() / 32768f : input.getFloat();
        return samples;
    }
    static final class HeadCounter {
        private long previous, wraps;
        private long firstMiningFrameEnd = Long.MAX_VALUE;
        boolean playedMining;
        void expectMining(long endFrame) { firstMiningFrameEnd = endFrame; }
        boolean reachedMining(long playedFrames) {
            if (playedFrames < firstMiningFrameEnd) return false;
            firstMiningFrameEnd = Long.MAX_VALUE;
            playedMining = true;
            return true;
        }
        long update(int raw) {
            long next = Integer.toUnsignedLong(raw);
            if (next < previous && previous - next > 0x80000000L) wraps += 1L << 32;
            previous = next;
            return wraps + next;
        }
    }
    long positionMs(long startMs, long unsignedHead, long framesWritten) {
        return startMs + Math.min(unsignedHead, framesWritten) * 1000 / rate;
    }
}
