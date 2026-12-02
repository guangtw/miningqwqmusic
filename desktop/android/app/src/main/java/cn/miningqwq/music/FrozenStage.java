package cn.miningqwq.music;

/** Streaming 48 kHz stereo port of the frozen B spatial path with optional adaptive tone controls. */
public final class FrozenStage {
    public static final int RATE = 48000;
    public static final int LATENCY = 912;
    private static final int WIDTH_STEP = 19200;
    private static final int WIDTH_WINDOW = 2048;
    private static final int RING = 4096;
    private static final int MASK = RING - 1;
    private final float[][] kernels;
    // Mirrored descending rings make each FIR history contiguous.
    private final float[] mid = new float[2 * RING], side = new float[2 * RING];
    private final float[] reflection = new float[RING];
    private int pos, widthFrame;
    private double prevDry, high, low;
    private final double hp = Math.tan(Math.PI * 390 / RATE);
    private final double lp = Math.tan(Math.PI * 6100 / RATE);
    private final double sideStep = -Math.expm1(-1.0 / (RATE * 2.0));
    private final double roomStep = -Math.expm1(-1.0 / (RATE * 1.1));
    private double sideGain = .40, sideTarget = .40, roomGain = 1, roomTarget = 1;

    public FrozenStage(float[][] kernels) {
        if (kernels.length != 3 || kernels[0].length != 1825 ||
                kernels[1].length != 1825 || kernels[2].length != 2546)
            throw new IllegalArgumentException("Expected frozen stereo 48 kHz kernels");
        this.kernels = kernels;
    }

    private static float convolve(float[] history, int offset, float[] kernel) {
        double sum = 0;
        for (int i = 0; i < kernel.length; i++) sum += kernel[i] * history[offset + i];
        return (float) sum;
    }

    private void updateWidth() {
        double m = 0, s = 0;
        for (int i = 1; i <= WIDTH_WINDOW; i++) {
            m += mid[pos + i] * mid[pos + i];
            s += side[pos + i] * side[pos + i];
        }
        if (m + s < .00015) return;
        double width = Math.max(0, Math.min(1, (s / (s + m) - .1) / .3));
        sideTarget = .53 - .22 * width;
        roomTarget = 1.10 - .28 * width;
    }

    private float delayedReflection(double samples) {
        int delay = (int) samples;
        float near = reflection[(pos + delay) & MASK];
        float far = reflection[(pos + delay + 1) & MASK];
        return (float) (near + (far - near) * (samples - delay));
    }

    /** Interleaved stereo floats. Carries FIR, room and width history between decoder buffers. */
    interface Tone {
        void apply(float[] frame, int at, double center, double sides, double rawMid, double rawSide);
    }
    public void process(float[] stereo, int frames) { process(stereo, frames, null); }
    void process(float[] stereo, int frames, Tone eq) {
        for (int i = 0; i < frames; i++) {
            if (widthFrame == WIDTH_STEP) { updateWidth(); widthFrame = 0; }
            float l = stereo[2 * i], r = stereo[2 * i + 1];
            mid[pos] = mid[pos + RING] = .5f * (l + r);
            side[pos] = side[pos + RING] = .5f * (l - r);
            float direct = side[pos + LATENCY];
            double nextHigh = (direct - prevDry + (1 - hp) * high) / (1 + hp);
            low = (lp * (nextHigh + high) + (1 - lp) * low) / (1 + lp);
            high = nextHigh;
            prevDry = direct;
            reflection[pos] = (float) low;
            double room = .16 * low + .069 * delayedReflection(.0113 * RATE)
                    - .042 * delayedReflection(.0187 * RATE);
            double center = convolve(mid, pos, kernels[0]);
            double sides = direct + convolve(mid, pos, kernels[1])
                    + sideGain * convolve(side, pos, kernels[2]);
            if (eq != null) {
                eq.apply(stereo, 2*i, center, sides, mid[pos], side[pos]);
                center = stereo[2*i]; sides = stereo[2*i+1];
            }
            sides += roomGain * room;
            stereo[2 * i] = (float) (.70 * (center + sides));
            stereo[2 * i + 1] = (float) (.70 * (center - sides));
            sideGain += (sideTarget - sideGain) * sideStep;
            roomGain += (roomTarget - roomGain) * roomStep;
            pos = (pos - 1) & MASK;
            widthFrame++;
        }
    }
}
