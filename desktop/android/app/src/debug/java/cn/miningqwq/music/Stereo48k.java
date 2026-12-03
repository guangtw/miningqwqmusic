package cn.miningqwq.music;

/** Stateful band-limited conversion to the frozen 48 kHz kernel clock. */
final class Stereo48k {
    private static final int TAPS = 32, PHASES = 256;
    private final float[][] weights = new float[PHASES][TAPS];
    private final float[] left = new float[TAPS], right = new float[TAPS];
    private final int rate;
    private int write, phase;

    Stereo48k(int rate) {
        this.rate = rate;
        double cutoff = Math.min(1, 48000.0 / rate);
        for (int p = 0; p < PHASES; ++p) {
            double sum = 0;
            for (int k = 0; k < TAPS; ++k) {
                double x = k - (TAPS / 2 - 1) - (double) p / PHASES;
                double sinc =
                        Math.abs(x) < 1e-10
                                ? cutoff
                                : Math.sin(Math.PI * cutoff * x) / (Math.PI * x);
                weights[p][k] = (float) (sinc * (.5 + .5 * Math.cos(Math.PI * x / (TAPS / 2))));
                sum += weights[p][k];
            }
            for (int k = 0; k < TAPS; ++k) weights[p][k] /= sum;
        }
    }

    int maxSamples(int frames) {
        return 2 * ((frames * 48000 + rate - 1) / rate);
    }

    int convert(float[] input, int samples, float[] output) {
        int out = 0;
        for (int i = 0; i < samples; i += 2) {
            write = (write + 1) % TAPS;
            left[write] = input[i];
            right[write] = input[i + 1];
            phase += 48000;
            while (phase >= rate) {
                phase -= rate;
                float[] bank = weights[phase * PHASES / 48000];
                float l = 0, r = 0;
                for (int k = 0; k < TAPS; k++) {
                    int at = (write + TAPS - k) % TAPS;
                    l += bank[k] * left[at];
                    r += bank[k] * right[at];
                }
                output[out++] = l;
                output[out++] = r;
            }
        }
        return out;
    }
}
