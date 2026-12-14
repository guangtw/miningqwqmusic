#pragma once
#include <algorithm>
#include <array>
#include <cmath>

namespace mining {
// Stereo-linked lookahead. Interpolate only the detector, never resample the music.
class PeakGuard {
    static constexpr int radius = 10, ramp = 96, ahead = 2 * ramp;
    struct Frame { double left, right; };
    std::array<Frame, 256> history_{};
    std::array<std::array<double, 2 * radius>, 3> phases_{};
    unsigned cursor_ = 0;
    int hold_ = 0;
    double reduction_ = 0;
    const double decay_ = std::exp(-1. / (48000 * .082));

    struct Average {
        std::array<double, ramp> samples{};
        int pos = 0;
        double sum = 0;
        double push(double value) {
            sum += value - samples[pos];
            samples[pos] = value;
            pos = (pos + 1) % ramp;
            return sum / ramp;
        }
    } attack_, smooth_;

    Frame past(unsigned age) const { return history_[(cursor_ - age) % history_.size()]; }
    double peak() const {
        const auto original = past(radius);
        double level = std::max(std::abs(original.left), std::abs(original.right));
        for (const auto& weights : phases_) {
            double l = 0, r = 0;
            for (unsigned i = 0; i < weights.size(); ++i) {
                const auto frame = past(i);
                l += frame.left * weights[i];
                r += frame.right * weights[i];
            }
            level = std::max({level, std::abs(l), std::abs(r)});
        }
        return level;
    }

public:
    static constexpr int latency = radius + ahead;
    PeakGuard() {
        // Three fractional positions after the original sample, Blackman-windowed sinc.
        const double pi = std::acos(-1.);
        for (int phase = 1; phase <= 3; ++phase) {
            auto& weights = phases_[phase - 1];
            double sum = 0;
            for (int i = 0; i < 2 * radius; ++i) {
                const double x = pi * (i - radius + phase * .25);
                weights[i] = std::sin(x) / x * (.42 + .5 * std::cos(x / radius) + .08 * std::cos(2 * x / radius));
                sum += weights[i];
            }
            for (double& w : weights) w /= sum;
        }
    }

    void process(float& left, float& right) {
        history_[cursor_] = {left, right};
        const double level = peak();
        constexpr double ceiling = .87;
        const double required = level > ceiling ? 1 - ceiling / level : 0;
        // Hold through both smoothing windows, so full attenuation arrives before
        // the detected peak. Allow the interpolator tail to pass before release.
        if (required >= reduction_) {
            reduction_ = required;
            hold_ = ahead + radius;
        } else if (hold_ > 0) {
            --hold_;
        } else {
            reduction_ = std::max(required, reduction_ * decay_);
        }
        const double gain = 1 - smooth_.push(attack_.push(reduction_));
        const auto delayed = past(latency);
        left = static_cast<float>(delayed.left * gain);
        right = static_cast<float>(delayed.right * gain);
        cursor_ = (cursor_ + 1) % history_.size();
    }
};
} // namespace mining
