package cn.miningqwq.music;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Format handling shared by the Android output engine and host tests. */
final class PcmFormat {
    // AudioFormat's stable Android constants, kept independent of Android for local tests.
    static final int PCM_16 = 2, PCM_FLOAT = 4, PCM_24 = 21, PCM_32 = 22;
    final int rate, channels, encoding, bytesPerFrame;
    PcmFormat(int rate, int channels, int encoding) {
        if (rate < 8000 || rate > 192000 || (channels != 1 && channels != 2)
                || (encoding != PCM_16 && encoding != PCM_FLOAT && encoding != PCM_24 && encoding != PCM_32))
            throw new IllegalArgumentException("Unsupported decoded PCM format");
        this.rate = rate; this.channels = channels; this.encoding = encoding;
        bytesPerFrame = channels * (encoding == PCM_16 ? 2 : encoding == PCM_24 ? 3 : 4);
    }
    boolean supportsMining() { return channels == 2 && (rate == 32000 || rate == 44100 || rate == 48000 || rate == 88200 ||
                rate == 96000 || rate == 176400 || rate == 192000); }
    int skipFrames(long targetUs, long bufferUs, int availableFrames) {
        if (targetUs <= bufferUs) return 0;
        long delta = targetUs - bufferUs;
        if (delta > (Long.MAX_VALUE - 999_999) / rate) return availableFrames;
        // Round up to avoid emitting a frame before the requested seek position.
        return (int)Math.min(availableFrames, (delta * rate + 999_999) / 1_000_000);
    }
    int readFloats(ByteBuffer input, float[] output) {
        input.order(ByteOrder.nativeOrder());
        int samples = Math.min(output.length, input.remaining() / (bytesPerFrame / channels));
        samples -= samples % channels;
        for (int i = 0; i < samples; i++) {
            switch (encoding) {
                case PCM_16: output[i] = input.getShort() / 32768f; break;
                case PCM_24:
                    int value = (input.get() & 255) | ((input.get() & 255) << 8) | (input.get() << 16);
                    output[i] = value / 8388608f; break;
                case PCM_32: output[i] = input.getInt() / 2147483648f; break;
                default: output[i] = input.getFloat();
            }
        }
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
