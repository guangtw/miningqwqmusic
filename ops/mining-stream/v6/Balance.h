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
    double dry, wet, sub, p, q, tilt, confidence, change, contrast, reserve, correction, smoothed, gain;
};
class Balance {
    Profile::Balance cfg;
    Filter input, output;
    History<Trace> f;
    History<Block> delayed;
    double trim, low = 0, low2 = 0;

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
        // Restore beat contrast on dense material. Leave dynamic passages
        // and rests alone. Share gain across the two ears.
        double shortTerm = f.mean(t, 5, &Trace::dry), phrase = f.mean(t, 66, &Trace::dry);
        double motion = 10. * std::log10((shortTerm + 1.e-8) / (phrase + 1.e-8));
        double crest = peak(t, 55, &Trace::p) / std::sqrt(phrase + 1.e-8);
        double dense = 1. - ramp(crest, 3.6f, 7.8f);
        // K-weighting is deliberately insensitive to deep kicks. In passages
        // with isolated hits, follow the *dry* low envelope instead. Never
        // give every sample of a sustained bass note an attack boost.
        double bed = f.mean(t, 62, &Trace::sub) + 1.e-8;
        double pulse = f.mean(t, 3, &Trace::sub);
        double high = pulse;
        for (int j = t - 60; j <= t + 60; j += 4)
            high = std::max(high, f.mean(j, 2, &Trace::sub));
        double rhythmic = ramp(high / bed, 1.7f, 3.8f) * ramp(high / (phrase + 1.e-8), .19f, .86f);
        double accent = ramp(pulse / bed, .23f, 1.74f);
        double contour = std::clamp(.47 * motion, -2., 1.25);
        x.contrast = dense * ((1. - .84 * rhythmic) * contour + rhythmic * (2.75 * accent - 1.34)) *
                     ramp(shortTerm / (phrase + 1.e-8), .04f, .35f);
        // Reserve headroom over a phrase before the linked peak guard.
        // A clipped master otherwise loses percussion to repeated limiting.
        double pressure = 20. * std::log10((trim * peak(t, 58, &Trace::q) + 1.e-8) / .87);
        x.reserve = dense * std::clamp((.49 + .23 * rhythmic) * pressure, 0., 1.74 + .87 * rhythmic);
    }

  public:
    static constexpr int delay = 75;
    Balance(const Profile& curves, int length, int lookahead)
        : cfg(curves.balance), f(lookahead + delay + 72, length), delayed(delay + 1, length), trim(curves.headroom) {}
    void dry(int t, const Block& wave, int n) {
        auto& x = f[t];
        input.measure(wave, n, x.dry, x.p);
        // 160 Hz detector only, shared by both channels.
        double energy = 0;
        for (int i = 0; i < 2 * n; i += 2) {
            low += .020726 * (.5 * (wave[i] + wave[i + 1]) - low);
            low2 += .020726 * (low - low2);
            energy += low2 * low2;
        }
        x.sub = energy / Hop;
    }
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
            x.correction = (-cfg.level * f.mean(i, 5, &Trace::tilt) - cfg.shape * x.change +
                            x.contrast - f.mean(i, 5, &Trace::reserve)) * x.confidence;
        }
        i = now - 73;
        if (i >= 0 && i <= f.end)
            f[i].smoothed = f.mean(i, 2, &Trace::correction);
        i = now - 74;
        if (i >= 0 && i <= f.end)
            f[i].gain = std::clamp(f.mean(i, 1, &Trace::smoothed), -4.5, 1.3);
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
