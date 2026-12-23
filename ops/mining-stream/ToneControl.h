#pragma once

#include <algorithm>
#include <array>
#include <cmath>

namespace mining {
// Estimate tonal balance from both channels. The same three filters are
// applied to mid and side, including at coefficient updates.
class ToneControl {
    static constexpr int hop = 128;
    static_assert(211200 % hop == 0);
    static constexpr double radians = 6.283185307179586 / 48000.;

    struct Filter {
        double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
        struct State {
            double z1 = 0, z2 = 0;
        } state[2];

        double process(double x, int ch) {
            auto& s = state[ch];
            const double y = b0 * x + s.z1;
            s.z1 = b1 * x - a1 * y + s.z2;
            s.z2 = b2 * x - a2 * y;
            return y;
        }

        // Butterworth detectors and Audio EQ Cookbook peaking/shelf sections.
        void detector(double hz, bool high = false) {
            const double w = radians * hz, c = std::cos(w), alpha = std::sin(w) / std::sqrt(2.);
            a1 = -2 * c / (1 + alpha);
            a2 = (1 - alpha) / (1 + alpha);
            b0 = b2 = (high ? 1 + c : 1 - c) / (2 * (1 + alpha));
            b1 = (high ? -2 : 2) * b0;
        }

        void bell(double hz, double q, double db) {
            const double w = radians * hz, a = std::pow(10., db / 40.);
            const double alpha = std::sin(w) / (2 * q), a0 = 1 + alpha / a;
            b0 = (1 + alpha * a) / a0;
            b1 = a1 = -2 * std::cos(w) / a0;
            b2 = (1 - alpha * a) / a0;
            a2 = (1 - alpha / a) / a0;
        }

        void shelf(double hz, double db) {
            const double w = radians * hz, c = std::cos(w), a = std::pow(10., db / 40.);
            const double beta = std::sqrt(2 * a) * std::sin(w);
            const double a0 = (a + 1) - (a - 1) * c + beta;
            b0 = a * ((a + 1) + (a - 1) * c + beta) / a0;
            b1 = -2 * a * ((a - 1) + (a + 1) * c) / a0;
            b2 = a * ((a + 1) + (a - 1) * c - beta) / a0;
            a1 = 2 * ((a - 1) - (a + 1) * c) / a0;
            a2 = ((a + 1) - (a - 1) * c - beta) / a0;
        }
    };

    Filter low_, bodyLo_, bodyHi_, top_, bass_, body_, air_;
    std::array<double, 4> energy_{}, average_{};
    double warmth_ = .94, depth_ = 0, sheen_ = 0;
    int frames_ = 0;

    static double ramp(double x) {
        x = std::clamp(x, 0., 1.);
        return x * x * (3 - 2 * x);
    }
    static double follow(double x, double target, double tau) {
        return x + (-std::expm1(-hop / (48000. * tau))) * (target - x);
    }

    void measure(double x, int ch) {
        const double body = bodyHi_.process(x, ch) - bodyLo_.process(x, ch);
        const double bass = low_.process(x, ch), air = top_.process(x, ch);
        energy_[0] += x * x;
        energy_[1] += body * body;
        energy_[2] += bass * bass;
        energy_[3] += air * air;
    }

    void update() {
        for (size_t i = 0; i < energy_.size(); ++i) {
            average_[i] = follow(average_[i], energy_[i] / hop, .44);
            energy_[i] = 0;
        }
        const double full = average_[0] + 1e-8;
        const double body = average_[1] / full, bass = average_[2] / full, treble = average_[3] / full;
        // Add less to already warm masters. Avoid raising empty bands
        // and back off the shelf on prominent high-frequency material.
        warmth_ = follow(warmth_, .94 - .50 * ramp((body - .32) / .62), .32);
        const double bassGain = 1.18 + .55 * (1 - ramp((bass - .12) / .38));
        depth_ = follow(depth_, bassGain * ramp(bass / .025), .21);
        sheen_ = follow(sheen_, 1.55 * (1 - ramp((treble - .008) / .045)) * ramp(treble / .0015), .30);
        body_.bell(212, .76, warmth_);
        bass_.bell(68, .78, depth_);
        air_.shelf(8500, sheen_);
    }

    double apply(double x, int ch) {
        return bass_.process(air_.process(body_.process(x, ch), ch), ch);
    }

public:
    ToneControl() {
        bodyLo_.detector(140);
        bodyHi_.detector(380);
        low_.detector(115);
        top_.detector(7000, true);
        body_.bell(212, .76, warmth_);
    }
    void process(double& mid, double& side) {
        measure(mid, 0);
        measure(side, 1);
        if (++frames_ == hop) {
            update();
            frames_ = 0;
        }
        mid = apply(mid, 0);
        side = apply(side, 1);
    }
};
} // namespace mining
