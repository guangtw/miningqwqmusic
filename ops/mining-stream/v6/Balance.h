#pragma once
#include "Profile.h"

namespace local6 {
struct Filter {
    // Continuous K-weighting. This is only a detector, not a filter on the output.
    double z[4][2]{};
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
    double dry, wet, p, q, tilt, confidence, change, correction, smoothed, gain;
};
class Balance {
    Profile::Balance cfg;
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
        double strength = std::pow(std::min(1., p / (peak(t, 23, &Trace::p) + 1.e-8)), 2.4);
        double delta = 20 * std::log10((q + 1.e-8) / (p + 1.e-8)) - target;
        double cap = cfg.ceiling;
        x.change = strength * std::clamp(delta, -cap, cap) * (delta < 0 ? cfg.recover : 1.);
        x.confidence = std::min(1., f.mean(t, 10, &Trace::dry) / 2.e-8);
    }

  public:
    static constexpr int delay = 75;
    Balance(const Profile& curves, int length, int lookahead)
        : cfg(curves.balance), f(lookahead + delay + 72, length), delayed(delay + 1, length) {}
    void dry(int t, const Block& wave, int n) { input.measure(wave, n, f[t].dry, f[t].p); }
    void wet(int t, const Block& wave, int n) {
        output.measure(wave, n, f[t].wet, f[t].q);
        delayed[t] = wave;
    }
    void advance(int now) {
        int i = now - 66;
        if (i >= 0 && i <= f.end)
            ratio(i);
        i = now - 71;
        if (i >= 0 && i <= f.end) {
            Trace& x = f[i];
            x.correction = (-cfg.level * f.mean(i, 5, &Trace::tilt) - cfg.shape * x.change) * x.confidence;
        }
        i = now - 73;
        if (i >= 0 && i <= f.end)
            f[i].smoothed = f.mean(i, 2, &Trace::correction);
        i = now - 74;
        if (i >= 0 && i <= f.end)
            f[i].gain = std::clamp(f.mean(i, 1, &Trace::smoothed), -.85, .65);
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
