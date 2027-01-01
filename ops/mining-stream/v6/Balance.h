#pragma once
#include "Profile.h"

namespace local6 {
struct Filter {
    // Continuous K-weighting. This is only a detector, not a filter on the output.
    double z[4][2]{};
    double dc[3]{}, pass[3]{}, voice = 0;
    // Matched control-only measurement on the dry and rendered center.
    // Reject low kicks before estimating the gain of sustained notes.
    double centerPower(const Block& wave, int n) {
        double energy = 0;
        for (int i = 0; i < n; ++i) {
            double v = .5 * (wave[2 * i] + wave[2 * i + 1]);
            for (int k = 0; k < 3; ++k) {
                pass[k] = .956 * (pass[k] + v - dc[k]);
                dc[k] = v;
                v = pass[k];
            }
            voice = .44 * v + .56 * voice;
            energy += voice * voice;
        }
        return energy / Hop;
    }
    double run(double x, int k) {
        double a = 1.53512485958697 * x + z[0][k];
        z[0][k] = -2.69169618940638 * x + 1.69065929318241 * a + z[1][k];
        z[1][k] = 1.19839281085285 * x - .73248077421585 * a;
        double b = a + z[2][k];
        z[2][k] = -2 * a + 1.99004745483398 * b + z[3][k];
        z[3][k] = a - .99007225036621 * b;
        return b;
    }
    void measure(const Block& wave, int samples, double& power, double& peak) {
        peak = 0;
        power = 0;
        for (int i = 0; i < samples * 2; i++) {
            double v = wave[i];
            double k = run(v, i & 1);
            peak = std::max(peak, std::abs(v));
            power += k * k;
        }
        power /= 2 * Hop;
    }
};
struct Trace {
    double dry, wet, p, q, tilt, confidence, change, correction, smoothed, gain, reserve;
    double centerIn, centerOut;
    Row<10> features;
};
class Balance {
    Profile::Balance cfg;
    const NeuralMix& mixer;
    const Row<3>& reserve;
    double trim;
    Filter input, output;
    History<Trace> f;
    History<Block> delayed;

    double peak(int t, int r, double Trace::* key) const {
        double v = 0;
        for (int i = t - r; i <= t + r; i++)
            v = std::max(v, f[i].*key);
        return v;
    }
    void ratio(int t) {
        Trace& x = f[t];
        auto change = [&](int n) {
            return 10 *
                   std::log10((f.mean(t, n, &Trace::wet) + 1.e-13) / (f.mean(t, n, &Trace::dry) + 1.e-13));
        };
        double target = change(66);
        x.tilt = std::clamp(change(10) - target, -.85, .85);
        double p = peak(t, 3, &Trace::p), q = peak(t, 3, &Trace::q);
        double far = peak(t, 23, &Trace::p);
        double strength = std::pow(std::min(1., p / (far + 1.e-8)), 2.4);
        if (mixer.enabled) {
            double brief = f.mean(t, 3, &Trace::dry) + 1.e-10;
            double sustained = f.mean(t, 23, &Trace::dry) + 1.e-10;
            x.features = {float(1.25 * std::log10(brief / sustained)),
                          float(1.25 * std::log10((p * p + 1.e-10) / brief) - 1.25),
                          float(1.25 * std::log10((far * far + 1.e-10) / sustained) - 1.5),
                          float(p / (far + 1.e-8)), float(change(3) - target)};
            auto center = [&](int n) {
                return 10 * std::log10((f.mean(t, n, &Trace::centerOut) + 1.e-10) /
                                       (f.mean(t, n, &Trace::centerIn) + 1.e-10));
            };
            const double longTerm = center(66), level = f.mean(t, 2, &Trace::centerIn);
            const double valid = std::min(1., level / 3.e-9);
            x.features[5] = float((center(2) - longTerm) * valid);
            x.features[6] = float((center(10) - longTerm) * valid);
            x.features[7] = float(10. / 12. * std::log10((level + 1.e-10) / (f.mean(t, 2, &Trace::dry) + 1.e-10)));
            x.features[8] = float(1.25 * std::log10((level + 1.e-10) / (f.mean(t, 23, &Trace::centerIn) + 1.e-10)));
            x.features[9] = float((center(0) - longTerm) * valid);
        }
        double delta = 20 * std::log10((q + 1.e-8) / (p + 1.e-8)) - target;
        double cap = cfg.ceiling;
        x.change = strength * std::clamp(delta, -cap, cap) * (delta < 0 ? cfg.recover : 1.);
        x.confidence = std::min(1., f.mean(t, 10, &Trace::dry) / 2.e-8);
    }

  public:
    static constexpr int delay = 75;
    Balance(const Profile& curves, int length, int lookahead)
        : cfg(curves.balance), mixer(curves.mixer), reserve(mixer.reserve), trim(curves.headroom),
          f(lookahead + delay + 72, length), delayed(delay + 1, length) {}
    void dry(int t, const Block& wave, int n) {
        input.measure(wave, n, f[t].dry, f[t].p);
        if (mixer.enabled)
            f[t].centerIn = input.centerPower(wave, n);
    }
    void wet(int t, const Block& wave, int n) {
        output.measure(wave, n, f[t].wet, f[t].q);
        if (mixer.enabled)
            f[t].centerOut = output.centerPower(wave, n);
        delayed[t] = wave;
    }
    void advance(int now) {
        // Fit a slow linked reserve around repeated peaks. The short safety
        // limiter still runs last. Both windows fit in the existing delay.
        int i = now - 48;
        if (reserve[1] > 0 && i >= 0 && i <= f.end) {
            double db = 20 * std::log10(std::max(1.e-12, peak(i, 48, &Trace::q) * trim / .858));
            double x = (db - reserve[2]) * reserve[0];
            double soft = std::max(x, 0.) + std::log1p(std::exp(-std::abs(x)));
            f[i].reserve = std::min(2.75, reserve[1] * soft / reserve[0]);
        }
        i = now - 66;
        if (i >= 0 && i <= f.end)
            ratio(i);
        i = now - 71;
        if (i >= 0 && i <= f.end) {
            Trace& x = f[i];
            const double level = -cfg.level * f.mean(i, 5, &Trace::tilt);
            if (mixer.enabled) {
                const auto& a = x.features;
                x.correction = mixer.follow({a[0], a[1], a[2], a[3], float(4. * level * x.confidence),
                                             float(-x.change * x.confidence), a[4], a[5], a[6], a[7], a[8], a[9]});
            } else {
                x.correction = (level - cfg.shape * x.change) * x.confidence;
            }
        }
        i = now - 73;
        if (i >= 0 && i <= f.end)
            f[i].smoothed = f.mean(i, 2, &Trace::correction);
        i = now - 74;
        if (i >= 0 && i <= f.end) {
            f[i].gain = std::clamp(f.mean(i, 1, &Trace::smoothed), -.85, .65);
            if (reserve[1] > 0)
                f[i].gain -= f.mean(i, 23, &Trace::reserve);
        }
    }
    const Block& apply(int t) {
        auto& buf = delayed[t];
        double a = f[t - 1].gain, b = f[t].gain, d = f[t + 1].gain;
        for (int j = 0; j < Hop; j++) {
            double w = static_cast<double>(j - Hop / 2) / Hop;
            double db = b + w * (w < 0 ? b - a : d - b);
            float v = static_cast<float>(std::exp(.1151292546497023 * db));
            buf[2 * j] *= v;
            buf[2 * j + 1] *= v;
        }
        return buf;
    }
};
} // namespace local6
