#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <complex>

namespace mining {
// Native 48 kHz mid/side tone controls. The four bands and their gain limits
// follow the site's adaptive EQ. State belongs to one uninterrupted decoder.
class StreamEq {
    const bool inEar_;
    struct Filter {
        double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0, z1 = 0, z2 = 0;
        double sample(double x) {
            const double y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            return y;
        }
        void detector(double w, double q, int type) {
            double c = std::cos(w), alpha = std::sin(w) / (2 * q), a0 = 1 + alpha;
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
        void tune(double hz, double q, double db, bool shelf = false) {
            const double w = 2 * M_PI * hz / 48000., c = std::cos(w), a = std::pow(10., db / 40.);
            double alpha = std::sin(w) / (2 * q), a0;
            if (shelf) {
                const double beta = std::sqrt(2 * a) * std::sin(w);
                a0 = (a + 1) - (a - 1) * c + beta;
                b0 = a * ((a + 1) + (a - 1) * c + beta) / a0;
                b1 = -2 * a * ((a - 1) + (a + 1) * c) / a0;
                b2 = a * ((a + 1) + (a - 1) * c - beta) / a0;
                a1 = 2 * ((a - 1) - (a + 1) * c) / a0;
                a2 = ((a + 1) - (a - 1) * c - beta) / a0;
            } else {
                a0 = 1 + alpha / a;
                b0 = (1 + alpha * a) / a0;
                b1 = a1 = -2 * c / a0;
                b2 = (1 - alpha * a) / a0;
                a2 = (1 - alpha / a) / a0;
            }
        }
    };
    static constexpr int n = 1024, hop = 1056;
    using Levels = std::array<double, 8>;
    std::array<float, n> mid_{}, side_{};
    std::array<double, n> window_{};
    std::array<std::complex<double>, n / 2> roots_{};
    std::array<Filter, 4> filters_{};
    std::array<double, 4> gains_{};
    int write_ = 0, until_ = n;
    double flatness = 0, voiceBody = 0, midEdge = 0, sideHistory = 0, sideColor = 0;
    // Production uses -ffast-math, which can fold isnan() to false.
    bool newPhrase = true;
    Filter lowBand, lowPass, centerVoiceBand, sideVoiceBand, highPass, bass, presence, sub, bodyMid, bodySide, air;
    double lowEnergy = 0, fullEnergy = 0, voiceEnergy = 0, sideEnergy = 0, highEnergy = 0;
    double fast = 0, low = 0, full = 0, voice = 0, sideVoice = 0, high = 0, bassDb = 0, voiceDb = 0, subDb = 0;
    int contourFrames = 0;
    static double unit(double x, double lo, double hi) { return std::clamp((x - lo) / (hi - lo), 0., 1.); }
    Levels levels(const std::array<float, n> &ring) {
        std::array<std::complex<double>, n> bins;
        for (int i = 0, j = 0; i < n; ++i) {
            bins[j] = ring[(write_ + i) % n] * window_[i];
            for (int bit = n >> 1; bit; bit >>= 1) {
                j ^= bit;
                if (j & bit)
                    break;
            }
        }
        for (int size = 2; size <= n; size *= 2) {
            for (int i = 0; i < n; i += size)
                for (int j = 0; j < size / 2; ++j) {
                    auto a = bins[i + j], b = bins[i + j + size / 2] * roots_[j * n / size];
                    bins[i + j] = a + b;
                    bins[i + j + size / 2] = a - b;
                }
        }
        const int bands[][2] = {{105, 205},   {230, 460},   {530, 1100},  {850, 1700},
                                {1750, 3650}, {3750, 5750}, {5800, 9200}, {9500, 14500}};
        double power = 0, logSum = 0;
        if (&ring == &mid_) {
            const int lo = (5800 * n + 47999) / 48000, hi = (9200 * n + 47999) / 48000;
            for (int k = lo; k < hi; ++k) {
                const double v = std::max(1e-20, std::norm(bins[k]));
                power += v;
                logSum += std::log(v);
            }
            flatness = std::exp(logSum / (hi - lo)) * (hi - lo) / power;
        }
        Levels out{};
        for (size_t i = 0; i < out.size(); ++i) {
            const auto &band = bands[i];
            for (int k = (band[0] * n + 47999) / 48000; k < (band[1] * n + 47999) / 48000; ++k)
                out[i] += std::norm(bins[k]);
            out[i] = 10 * std::log10(
                              std::max(1e-13, out[i] * 2 / (n * n * .375 * std::log2(double(band[1]) / band[0]))));
        }
        return out;
    }
    void update() {
        const auto m = levels(mid_), s = levels(side_);
        const double peakM = *std::max_element(m.begin(), m.end()), peakS = *std::max_element(s.begin(), s.end());
        const bool quiet = std::max(peakM, peakS) < -60;
        // Frozen ChorusCompareDetector, versionMix = 1.
        const double presence = m[4] - (.65 * m[3] + .35 * m[5]);
        const double edge = m[6] - (.55 * m[4] + .45 * m[5]);
        double dt = hop / (double)48000;
        voiceBody = std::max(unit(std::max(m[3], m[4]), -58, -37), voiceBody * std::exp(-dt / .18));
        double broad = unit(flatness, .025, .32);
        if (newPhrase)
            midEdge = edge;
        double edgeRise = edge - midEdge;
        if (peakM > -60 || inEar_)
            midEdge += (1 - std::exp(-dt / (inEar_ ? 1.35 : 1.8))) * (edge - midEdge);
        double sharp = std::max(unit(edge, -1.7, 5.3) * unit(m[6] - peakM, -22, -11) * unit(m[6], -62, -44) *
                                    (.38 + .62 * broad) * (.52 + .48 * voiceBody),
                                unit(edgeRise, 2, 9) * unit(m[6] - peakM, -23, -10) * unit(m[6], -60, -41) * broad *
                                    voiceBody);
        double band = std::max(s[6], s[7]), tilt = s[7] - s[5], color = .55 * (s[6] - s[5]) + .45 * tilt;
        if (newPhrase) {
            sideHistory = band;
            sideColor = color;
        }
        double onset = unit(band - sideHistory, 3, 12), departure = color - sideColor;
        sideHistory += (1 - std::exp(-dt / .32)) * (band - sideHistory);
        double present = unit(band - peakS, -35, -19) * unit(band, -69, -49);
        // Keep old spectral history from surviving a long mid-only passage.
        // Bound the memory relative to the 24 s preroll, including quiet bands.
        if (inEar_)
            sideColor += (1 - std::exp(-dt / 1.35)) * (color - sideColor);
        else if (present > .1)
            sideColor += (1 - std::exp(-dt / 2.4)) * std::max(-12., std::min(12., departure));
        double lift = .95 * (1 - unit(tilt, -17, -8)) + .95 * unit(-departure, 1.5, 7.5);
        double cut = 1.05 * unit(tilt, -4.5, 2) + .95 * unit(departure, 2, 8);
        const double targets[] = {
            -2.6 * unit(s[1] - .5 * (s[0] + s[2]), 1.1, 6.5) * unit(s[1] - m[1], -23, -7) * unit(s[1], -63, -45),
            1.7 * (1 - unit(presence, -3.8, 2.4)) * (1 - sharp) * unit(m[4] - peakM, -33, -20) *
                unit(m[4], -64, -46),
            -2.6 * sharp, present * std::max(-1.65, std::min(1.65, lift - cut)) * (1 - .82 * onset)};
        newPhrase = quiet;
        if (quiet) voiceBody = 0;
        const double hz[] = {330, 2450, 7200, 8900}, q[] = {.82, .85, 1.4, .7};
        const double attack[] = {.22, .21, .022, .16}, release[] = {.75, .53, .20, .56};
        for (int i = 0; i < 4; ++i) {
            const double target = quiet ? 0 : targets[i];
            const double tau = quiet ? .22 : std::abs(target) > std::abs(gains_[i]) ? attack[i] : release[i];
            gains_[i] += (target - gains_[i]) * (-std::expm1(-hop / (48000 * tau)));
            filters_[i].tune(hz[i], q[i], gains_[i], i == 3);
        }
    }

public:
    enum class Profile { Frozen, InEar };
    explicit StreamEq(Profile profile = Profile::Frozen) : inEar_(profile == Profile::InEar) {
        bodyMid.tune(230, .78, .95);
        bodySide.tune(230, .78, .95);
        air.tune(10900, .7, .63, true);
        lowBand.detector(2 * M_PI * 77 / 48000, .85, 0);
        lowPass.detector(2 * M_PI * 150 / 48000, .7071, 1);
        centerVoiceBand.detector(2 * M_PI * 1800 / 48000, .83, 0);
        sideVoiceBand.detector(2 * M_PI * 1800 / 48000, .83, 0);
        highPass.detector(2 * M_PI * std::min(5700., .45 * 48000) / 48000, 1.0848, 2);
        for (int i = 0; i < n; ++i)
            window_[i] = .5 - .5 * std::cos(2 * M_PI * i / n);
        for (int i = 0; i < n / 2; ++i)
            roots_[i] = std::polar(1., -2 * M_PI * i / n);
    }
    static double smooth(double x) {
        double t = unit(x, 0, 1);
        return t * t * (3 - 2 * t);
    }
    static double follow(double x, double y, double tau) {
        return x + (y - x) * (-std::expm1(-128. / (48000 * tau)));
    }
    void apply(double &center, double &sides, double rawMid, double rawSide) {
        mid_[write_] = center;
        side_[write_] = sides;
        write_ = (write_ + 1) % n;
        if (--until_ == 0) {
            update();
            until_ = hop;
        }
        center = filters_[2].sample(filters_[1].sample(center));
        sides = filters_[3].sample(filters_[0].sample(sides));
        double b = lowPass.sample(lowBand.sample(center));
        double v = centerVoiceBand.sample(rawMid), sv = sideVoiceBand.sample(rawSide), h = highPass.sample(rawMid);
        lowEnergy += b * b;
        fullEnergy += center * center;
        voiceEnergy += v * v;
        sideEnergy += sv * sv;
        highEnergy += h * h;
        if (++contourFrames == 128) {
            fast = follow(fast, lowEnergy / 128, .024);
            low = follow(low, lowEnergy / 128, .38);
            full = follow(full, fullEnergy / 128, .38);
            double share = low / (full + 1e-10), dense = smooth((share - .18) / .48),
                   absolute = smooth((low - .012) / .056);
            double onset = unit(fast / (low + .000004) - 1, 0, 1.8);
            double active = smooth((fast - .000001) / .00010) * smooth((share - .002) / .016);
            double target =
                active * (1 - .48 * absolute) * (1.32 * (1 - .92 * dense) + .53 * onset * (1 - .52 * dense));
            bassDb = follow(bassDb, target, target > bassDb ? .042 : .17);
            voice = follow(voice, voiceEnergy / 128, .14);
            sideVoice = follow(sideVoice, sideEnergy / 128, .14);
            high = follow(high, highEnergy / 128, .042);
            double centered = voice / (voice + sideVoice + 1e-12), bright = high / (voice + .000015);
            double vt = .93 * smooth((voice - .000010) / .00045) * smooth((centered - .53) / .34) *
                        (1 - smooth((bright - .095) / .50));
            voiceDb = follow(voiceDb, vt, vt > voiceDb ? .13 : .055);
            // Support the bottom octave in lighter mixes without stacking
            // boosts on masters already dominated by sustained bass.
            if (inEar_) {
                const double depth = active * (1 - .84 * dense) * (1 - .68 * absolute) * 2.10;
                subDb = follow(subDb, depth, depth > subDb ? .065 : .21);
                sub.tune(49, .82, subDb);
                bass.tune(82, .96, bassDb);
            } else {
                bass.tune(77, .93, bassDb);
            }
            presence.tune(1860, .94, voiceDb, false);
            contourFrames = 0;
            lowEnergy = fullEnergy = voiceEnergy = sideEnergy = highEnergy = 0;
        }
        center = inEar_ ? air.sample(presence.sample(bass.sample(sub.sample(center))))
                        : presence.sample(bass.sample(center));
    }
    // After the dry/wet blend, use identical curves and independent state.
    // This adds body without moving a panned note or boosting only the lead.
    void applyBody(double &mid, double &side) {
        mid = bodyMid.sample(mid);
        side = bodySide.sample(side);
    }
    void process(float *stereo, size_t frames) {
        for (size_t i = 0; i < frames; ++i) {
            const float l = stereo[2 * i], r = stereo[2 * i + 1];
            double m = (l + r) * .5f, s = (l - r) * .5f;
            apply(m, s, m, s);
            stereo[2 * i] = m + s;
            stereo[2 * i + 1] = m - s;
        }
    }
};
} // namespace mining
