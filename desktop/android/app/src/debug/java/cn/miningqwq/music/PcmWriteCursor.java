package cn.miningqwq.music;

import java.io.IOException;

/** Tracks sample offsets across nonblocking partial AudioTrack writes. */
final class PcmWriteCursor {
    private final int limit, channels;
    private int offset;
    PcmWriteCursor(int samples, int channels) {
        if (channels < 1 || samples < 0 || samples % channels != 0) throw new IllegalArgumentException();
        this.limit = samples; this.channels = channels;
    }
    boolean done() { return offset == limit; }
    int offset() { return offset; }
    int remaining() { return limit - offset; }
    int accept(int written) throws IOException {
        if (written < 0 || written > remaining() || written % channels != 0)
            throw new IOException("Invalid AudioTrack write: " + written);
        offset += written;
        return written / channels;
    }
}
