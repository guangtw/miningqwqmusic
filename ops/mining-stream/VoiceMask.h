#pragma once

#include "VoiceWeights.h"
#include <algorithm>
#include <array>
#include <cmath>

namespace mining {
// Estimate the fraction of center power attributable to the lead. Only
// current and past spectra are used. See ops/mining-lab/features.py.
class VoiceMask {
public:
    static constexpr int groups = 320;
    using Power = std::array<double, groups>;
    static int group(int k) { return k < 192 ? k : 192 + (k - 192) / 6; }

private:
    using Context = std::array<float, groups>;
    using Features = std::array<float, 64>;

    static float logPower(double x) { return std::log2(float(x + 1e-6)) * .125f; }

    struct Prefix {
        std::array<double, groups + 1> sums{};
        explicit Prefix(const Power& x) {
            for (int k = 0; k < groups; ++k) sums[k + 1] = sums[k] + x[k];
        }
        double sum(int lo, int hi) const { return sums[hi] - sums[lo]; }
        float local(int k, int radius) const {
            const int lo = std::max(k - radius, 0), hi = std::min(k + radius + 1, groups);
            return logPower(sum(lo, hi) / (hi - lo));
        }
    };

    struct Envelope {
        Power power{};
        Context log{};
        void update(const Power& x, double rate) {
            for (int k = 0; k < groups; ++k) {
                power[k] += rate * (x[k] - power[k]);
                log[k] = logPower(power[k]);
            }
        }
    };

    struct Channel {
        Envelope fast, recent, slow;
        Context log{}, contrast{}, fastContrast{}, slowContrast{};
        void analyze(const Power& x, const Prefix& p) {
            // At 100 frames/s these have time constants of ~35, 228 and 620 ms.
            fast.update(x, .25);
            recent.update(x, .043);
            slow.update(x, .016);
            const Prefix a(fast.power), b(slow.power);
            for (int k = 0; k < groups; ++k) {
                log[k] = logPower(x[k]);
                contrast[k] = log[k] - p.local(k, 2);
                fastContrast[k] = fast.log[k] - a.local(k, 4);
                slowContrast[k] = slow.log[k] - b.local(k, 4);
            }
        }
    } m_, s_;

    // Each row describes one FFT bin's response to 96 log-spaced
    // fundamental candidates (~80 to 840 Hz). No hard pitch decision:
    // a polyphonic frame can support more than one harmonic series.
    struct Harmonics {
        static constexpr int bins = 192, pitches = 96;
        using Scores = std::array<double, pitches>;
        std::array<Scores, bins> basis{};
        Power now{}, history{};
        double strength = 0;

        Harmonics() {
            for (int j = 0; j < pitches; ++j) {
                const double f0 = 80 * std::exp2(j / 28.);
                const double step = 2 * std::acos(-1.) * (48000. / 2048) / f0;
                for (int k = 0; k < bins; ++k) basis[k][j] = std::cos(k * step);
            }
        }
        void analyze(const Power& m, Features& f) {
            Scores score{};
            double total = .001;
            for (int k = 4; k < 160; ++k) {
                const double amp = std::sqrt(m[k]);
                total += amp;
                for (int j = 0; j < pitches; ++j) score[j] += amp * basis[k][j];
            }
            const double peak = *std::max_element(score.begin(), score.end()) / total;
            strength += .083 * (peak - strength);
            double norm = 0, concentration = 0, pitch = 0;
            for (auto& v : score) {
                v = std::exp(24 * (v / total - peak));
                norm += v;
            }
            for (int j = 0; j < pitches; ++j) {
                score[j] /= norm;
                concentration += score[j] * score[j];
                pitch += score[j] * (j / 48. - 1.);
            }
            f[48] = float(peak);
            f[49] = float(strength);
            f[50] = float(concentration);
            f[51] = float(pitch);
            for (int k = 0; k < bins; ++k) {
                double value = 0;
                for (int j = 0; j < pitches; ++j) value += score[j] * basis[k][j];
                now[k] = value;
                history[k] += .22 * (value - history[k]);
            }
        }
    } harmonics_;

    double recentEnergy_ = 0;
    static void texture(const Power& power, const Power& fast, int channel, Features& f) {
        constexpr int edges[] = {4, 32, 160};
        for (int b = 0; b < 2; ++b) {
            const int lo = edges[b], hi = edges[b + 1];
            double sum = 0, amps = 0, deviation = 0;
            for (int k = lo; k < hi; ++k) {
                const double amp = std::sqrt(power[k]);
                const double delta = amp - std::sqrt(fast[k]);
                sum += power[k];
                amps += amp;
                deviation += delta * delta;
            }
            const float mean = logPower(sum / (hi - lo));
            amps /= hi - lo;
            f[54 + 2*b + channel] = mean - logPower(amps * amps);
            f[58 + 2*b + channel] = logPower(deviation / (hi - lo)) - mean;
        }
    }

    template<size_t N, size_t M>
    static std::array<float, M> dense(const std::array<float, N>& in, const float (&w)[N][M],
                                      const float (&bias)[M]) {
        std::array<float, M> a;
        std::copy_n(bias, M, a.begin());
        for (size_t i = 0; i < N; ++i)
            for (size_t j = 0; j < M; ++j)
                a[j] += in[i] * w[i][j];
        for (auto& x : a) x = std::max(x, 0.f);
        return a;
    }

    static double estimate(const Features& f) {
        using namespace voice;
        const auto hidden = dense(dense(f, weights0, bias0), weights1, bias1);
        float logit = bias2[0];
        for (size_t j = 0; j < hidden.size(); ++j) logit += hidden[j] * weights2[j][0];
        return 1. / (1. + std::exp(-std::clamp(logit, -16.f, 16.f)));
    }

public:
    Power infer(const Power& mid, const Power& side) {
        const Prefix pm(mid), ps(side);
        m_.analyze(mid, pm);
        s_.analyze(side, ps);
        const float total = logPower(pm.sums.back() + ps.sums.back() + .02);
        Features f{};
        constexpr int edges[] = {0, 6, 14, 26, 48, 88, 160, 224, 320};
        for (int b = 0; b < 8; ++b) {
            const double a = pm.sum(edges[b], edges[b + 1]);
            const double z = ps.sum(edges[b], edges[b + 1]);
            f[16 + 2*b] = logPower(a + z) - total;
            f[17 + 2*b] = logPower(a) - logPower(z);
        }
        // Broadband concentration and how far that band is above its slow history.
        constexpr int bands[] = {4, 25, 160};
        for (int b = 0; b < 2; ++b) {
            const int lo = bands[b], hi = bands[b + 1];
            double history = 0;
            for (int k = lo; k < hi; ++k) history += m_.slow.power[k];
            const float mean = logPower(pm.sum(lo, hi) / (hi - lo));
            f[44 + 2*b] = logPower(*std::max_element(mid.begin() + lo, mid.begin() + hi)) - mean;
            f[45 + 2*b] = mean - logPower(history / (hi - lo));
        }
        harmonics_.analyze(mid, f);
        texture(mid, m_.fast.power, 0, f);
        texture(side, s_.fast.power, 1, f);
        f[62] = logPower(*std::max_element(mid.begin() + 32, mid.begin() + 96))
              - logPower(*std::max_element(mid.begin() + 96, mid.begin() + 160));
        const double energy = pm.sum(4, 160) + ps.sum(4, 160);
        recentEnergy_ += .083 * (energy - recentEnergy_);
        f[63] = logPower(energy) - logPower(recentEnergy_);
        Power mask{};
        for (int k = 0; k < groups; ++k) {
            if (mid[k] < 1e-7) continue;
            const auto m = m_.log[k], s = s_.log[k];
            const auto a = m_.recent.log[k], b = s_.recent.log[k];
            f[0] = k / 160.f - 1;
            f[1] = std::log2(float(k + 1)) * .25f - 1;
            f[2] = m - total;
            f[3] = s - total;
            f[4] = m - s;
            f[5] = a - b;
            f[6] = m - a;
            f[7] = s - b;
            f[8] = m_.contrast[k];
            f[9] = s_.contrast[k];
            f[10] = pm.local(k, 2) - ps.local(k, 2);
            const float xm = pm.local(k, 8), xs = ps.local(k, 8);
            f[11] = m - xm;
            f[12] = s - xs;
            f[13] = xm - xs;
            f[32] = m_.fast.log[k] - m_.slow.log[k];
            f[33] = s_.fast.log[k] - s_.slow.log[k];
            f[34] = m_.fast.log[k] - s_.fast.log[k];
            f[35] = (m - m_.fast.log[k]) - (s - s_.fast.log[k]);
            f[36] = m_.fastContrast[k];
            f[37] = m_.slowContrast[k];
            f[38] = s_.fastContrast[k];
            f[39] = s_.slowContrast[k];
            int i = 0;
            for (int j : {(k + 1) / 2, std::min(2*k, groups - 1)}) {
                f[14 + i] = m_.log[j] - s_.log[j];
                f[40 + 2*i] = m_.contrast[j];
                f[41 + 2*i] = m_.fastContrast[j];
                ++i;
            }
            f[52] = float(harmonics_.now[k]);
            f[53] = float(harmonics_.history[k]);
            mask[k] = estimate(f);
        }
        return mask;
    }
};
} // namespace mining
