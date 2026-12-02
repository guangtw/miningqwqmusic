package cn.miningqwq.music;

/** Mid/side adaptive tone controls for decoded PCM. One instance per seek or track. */
final class StreamEq implements FrozenStage.Tone {
    private static final int[][] BANDS = {
        {105, 205},
        {230, 460},
        {530, 1100},
        {850, 1700},
        {1750, 3650},
        {3750, 5750},
        {5800, 9200},
        {9500, 14500}
    };
    private static final double[] HZ = {330, 2450, 7200, 8900}, Q = {.82, .85, 1.4, .7};
    private static final double[] ATTACK = {.22, .21, .022, .16}, RELEASE = {.75, .53, .20, .56};
    private final int rate, size, hop;
    private final double[] window, real, imag, cos, sin;
    private final int[] reverse;
    private final float[] mid, side;
    private final double[] m = new double[8], s = new double[8], gain = new double[4];
    private final Band[] filters = {new Band(), new Band(), new Band(), new Band()};
    private int write, until, contourFrames;
    private double flatness,
            voiceBody,
            midEdge = Double.NaN,
            sideHistory = Double.NaN,
            sideColor = Double.NaN;
    private final Band lowBand = new Band(),
            lowPass = new Band(),
            centerVoiceBand = new Band(),
            sideVoiceBand = new Band(),
            highPass = new Band(),
            bass = new Band(),
            presence = new Band();
    private double lowEnergy, fullEnergy, voiceEnergy, sideEnergy, highEnergy;
    private double fast, low, full, voice, sideVoice, high, bassDb, voiceDb;

    StreamEq(int rate) {
        this.rate = rate;
        size = 1 << (int) Math.round(Math.log(rate * .024) / Math.log(2));
        until = size;
        hop = (int) Math.round(rate * .022);
        window = new double[size];
        real = new double[size];
        imag = new double[size];
        cos = new double[size / 2];
        sin = new double[size / 2];
        reverse = new int[size];
        mid = new float[size];
        side = new float[size];
        lowBand.detector(2 * Math.PI * 77 / rate, .85, 0);
        lowPass.detector(2 * Math.PI * 150 / rate, .7071, 1);
        centerVoiceBand.detector(2 * Math.PI * 1800 / rate, .83, 0);
        sideVoiceBand.detector(2 * Math.PI * 1800 / rate, .83, 0);
        highPass.detector(2 * Math.PI * Math.min(5700., .45 * rate) / rate, 1.0848, 2);
        for (int i = 0; i < size; i++) {
            window[i] = .5 - .5 * Math.cos(2 * Math.PI * i / size);
            reverse[i] = Integer.reverse(i) >>> (32 - Integer.numberOfTrailingZeros(size));
            if (i < size / 2) {
                cos[i] = Math.cos(-2 * Math.PI * i / size);
                sin[i] = Math.sin(-2 * Math.PI * i / size);
            }
        }
    }

    private static final class Band {
        double b0 = 1, b1, b2, a1, a2, z1, z2;

        double sample(double x) {
            double y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            return y;
        }

        void detector(double w, double q, int type) {
            double c = Math.cos(w), alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha;
            a1 = -2 * c / a0;
            a2 = (1 - alpha) / a0;
            if (type == 0) {
                b0 = alpha / a0;
                b1 = 0;
                b2 = -b0;
            } else {
                b0 = (type == 1 ? 1 - c : 1 + c) / (2 * a0);
                b1 = (type == 1 ? 2 : -2) * b0;
                b2 = b0;
            }
        }

        void tune(double w, double q, double db, boolean shelf) {
            double c = Math.cos(w), a = Math.pow(10, db / 40);
            if (shelf) {
                double beta = Math.sqrt(2 * a) * Math.sin(w), a0 = (a + 1) - (a - 1) * c + beta;
                b0 = a * ((a + 1) + (a - 1) * c + beta) / a0;
                b1 = -2 * a * ((a - 1) + (a + 1) * c) / a0;
                b2 = a * ((a + 1) + (a - 1) * c - beta) / a0;
                a1 = 2 * ((a - 1) - (a + 1) * c) / a0;
                a2 = ((a + 1) - (a - 1) * c - beta) / a0;
            } else {
                double alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha / a;
                b0 = (1 + alpha * a) / a0;
                b1 = a1 = -2 * c / a0;
                b2 = (1 - alpha * a) / a0;
                a2 = (1 - alpha / a) / a0;
            }
        }
    }

    private void levels(float[] ring, double[] levels) {
        for (int i = 0; i < size; i++) {
            real[reverse[i]] = ring[(write + i) % size] * window[i];
            imag[i] = 0;
        }
        for (int span = 2; span <= size; span *= 2) {
            for (int i = 0; i < size; i += span)
                for (int j = 0; j < span / 2; j++) {
                    int l = i + j, r = l + span / 2, k = j * size / span;
                    double br = real[r] * cos[k] - imag[r] * sin[k],
                            bi = imag[r] * cos[k] + real[r] * sin[k];
                    real[r] = real[l] - br;
                    imag[r] = imag[l] - bi;
                    real[l] += br;
                    imag[l] += bi;
                }
        }
        if (ring == mid) {
            int lo = (5800 * size + rate - 1) / rate,
                    hi = Math.min(size / 2, (9200 * size + rate - 1) / rate);
            double power = 0, logSum = 0;
            for (int k = lo; k < hi; k++) {
                double v = Math.max(1e-20, real[k] * real[k] + imag[k] * imag[k]);
                power += v;
                logSum += Math.log(v);
            }
            flatness = hi > lo ? Math.exp(logSum / (hi - lo)) * (hi - lo) / power : 0;
        }
        for (int i = 0; i < 8; i++) {
            int lo = BANDS[i][0], hi = BANDS[i][1];
            double power = 0;
            for (int k = (lo * size + rate - 1) / rate;
                    k < Math.min(size / 2, (hi * size + rate - 1) / rate);
                    k++) power += real[k] * real[k] + imag[k] * imag[k];
            levels[i] =
                    10
                            * Math.log10(
                                    Math.max(
                                            1e-13,
                                            power
                                                    * 2
                                                    / (size
                                                            * size
                                                            * .375
                                                            * (Math.log((double) hi / lo)
                                                                    / Math.log(2)))));
        }
    }

    private static double unit(double x, double lo, double hi) {
        return Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
    }

    private void update() {
        levels(mid, m);
        levels(side, s);
        double peakM = -130, peakS = -130;
        for (int i = 0; i < 8; i++) {
            peakM = Math.max(peakM, m[i]);
            peakS = Math.max(peakS, s[i]);
        }
        boolean quiet = Math.max(peakM, peakS) < -60;
        double presence = m[4] - (.65 * m[3] + .35 * m[5]), edge = m[6] - (.55 * m[4] + .45 * m[5]);
        double dt = hop / (double) rate;
        voiceBody = Math.max(unit(Math.max(m[3], m[4]), -58, -37), voiceBody * Math.exp(-dt / .18));
        double broad = unit(flatness, .025, .32);
        if (Double.isNaN(midEdge)) midEdge = edge;
        double edgeRise = edge - midEdge;
        if (peakM > -60) midEdge += (1 - Math.exp(-dt / 1.8)) * (edge - midEdge);
        double sharp =
                Math.max(
                        unit(edge, -1.7, 5.3)
                                * unit(m[6] - peakM, -22, -11)
                                * unit(m[6], -62, -44)
                                * (.38 + .62 * broad)
                                * (.52 + .48 * voiceBody),
                        unit(edgeRise, 2, 9)
                                * unit(m[6] - peakM, -23, -10)
                                * unit(m[6], -60, -41)
                                * broad
                                * voiceBody);
        double band = Math.max(s[6], s[7]),
                tilt = s[7] - s[5],
                color = .55 * (s[6] - s[5]) + .45 * tilt;
        if (Double.isNaN(sideHistory)) sideHistory = band;
        if (Double.isNaN(sideColor)) sideColor = color;
        double onset = unit(band - sideHistory, 3, 12), departure = color - sideColor;
        sideHistory += (1 - Math.exp(-dt / .32)) * (band - sideHistory);
        double present = unit(band - peakS, -35, -19) * unit(band, -69, -49);
        if (present > .1)
            sideColor += (1 - Math.exp(-dt / 2.4)) * Math.max(-12., Math.min(12., departure));
        double lift = .95 * (1 - unit(tilt, -17, -8)) + .95 * unit(-departure, 1.5, 7.5);
        double cut = 1.05 * unit(tilt, -4.5, 2) + .95 * unit(departure, 2, 8);
        double[] target = {
            -2.6
                    * unit(s[1] - .5 * (s[0] + s[2]), 1.1, 6.5)
                    * unit(s[1] - m[1], -23, -7)
                    * unit(s[1], -63, -45),
            1.7
                    * (1 - unit(presence, -3.8, 2.4))
                    * (1 - sharp)
                    * unit(m[4] - peakM, -33, -20)
                    * unit(m[4], -64, -46),
            -2.6 * sharp,
            present * Math.max(-1.65, Math.min(1.65, lift - cut)) * (1 - .82 * onset)
        };
        if (quiet) {
            sideHistory = sideColor = midEdge = Double.NaN;
            voiceBody = 0;
        }
        for (int i = 0; i < 4; i++) {
            double next = quiet ? 0 : target[i];
            double tau = quiet ? .22 : Math.abs(next) > Math.abs(gain[i]) ? ATTACK[i] : RELEASE[i];
            gain[i] += (next - gain[i]) * (-Math.expm1(-hop / (rate * tau)));
            filters[i].tune(
                    2 * Math.PI * Math.min(.45 * rate, HZ[i]) / rate, Q[i], gain[i], i == 3);
        }
    }

    static double smooth(double x) {
        double t = unit(x, 0, 1);
        return t * t * (3 - 2 * t);
    }

    private double follow(double x, double y, double tau) {
        return x + (y - x) * (-Math.expm1(-128. / (rate * tau)));
    }

    public void apply(
            float[] stereo, int at, double center, double sides, double rawMid, double rawSide) {
        mid[write] = (float) center;
        side[write] = (float) sides;
        write = (write + 1) % size;
        if (--until == 0) {
            update();
            until = hop;
        }
        center = filters[2].sample(filters[1].sample(center));
        sides = filters[3].sample(filters[0].sample(sides));
        double b = lowPass.sample(lowBand.sample(center));
        double v = centerVoiceBand.sample(rawMid),
                sv = sideVoiceBand.sample(rawSide),
                h = highPass.sample(rawMid);
        lowEnergy += b * b;
        fullEnergy += center * center;
        voiceEnergy += v * v;
        sideEnergy += sv * sv;
        highEnergy += h * h;
        if (++contourFrames == 128) {
            fast = follow(fast, lowEnergy / 128, .024);
            low = follow(low, lowEnergy / 128, .38);
            full = follow(full, fullEnergy / 128, .38);
            double share = low / (full + 1e-10),
                    dense = smooth((share - .18) / .48),
                    absolute = smooth((low - .012) / .056);
            double onset = unit(fast / (low + .000004) - 1, 0, 1.8);
            double active = smooth((fast - .000001) / .00010) * smooth((share - .002) / .016);
            double target =
                    active
                            * (1 - .48 * absolute)
                            * (1.32 * (1 - .92 * dense) + .53 * onset * (1 - .52 * dense));
            bassDb = follow(bassDb, target, target > bassDb ? .042 : .17);
            voice = follow(voice, voiceEnergy / 128, .14);
            sideVoice = follow(sideVoice, sideEnergy / 128, .14);
            high = follow(high, highEnergy / 128, .042);
            double centered = voice / (voice + sideVoice + 1e-12),
                    bright = high / (voice + .000015);
            double vt =
                    .93
                            * smooth((voice - .000010) / .00045)
                            * smooth((centered - .53) / .34)
                            * (1 - smooth((bright - .095) / .50));
            voiceDb = follow(voiceDb, vt, vt > voiceDb ? .13 : .055);
            bass.tune(2 * Math.PI * 77 / rate, .93, bassDb, false);
            presence.tune(2 * Math.PI * 1860 / rate, .94, voiceDb, false);
            contourFrames = 0;
            lowEnergy = fullEnergy = voiceEnergy = sideEnergy = highEnergy = 0;
        }
        stereo[at] = (float) presence.sample(bass.sample(center));
        stereo[at + 1] = (float) sides;
    }

    void process(float[] stereo, int frames) {
        for (int i = 0; i < frames; i++) {
            int at = 2 * i;
            double mid = (stereo[at] + stereo[at + 1]) * .5f,
                    side = (stereo[at] - stereo[at + 1]) * .5f;
            apply(stereo, at, mid, side, mid, side);
            float m = stereo[at], s = stereo[at + 1];
            stereo[at] = m + s;
            stereo[at + 1] = m - s;
        }
    }
}
