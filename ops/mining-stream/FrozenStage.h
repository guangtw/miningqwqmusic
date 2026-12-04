#pragma once

#include "StreamEq.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>

// Frozen B for interleaved 48 kHz stereo. One instance per uninterrupted stream.
namespace mining {
struct Kernels {
    std::array<float, 1825> center{}, crossfeed{};
    std::array<float, 2546> surround{};
};

class FrozenStage {
public:
    static constexpr int latency = 912;
    explicit FrozenStage(const Kernels& kernels) : kernels_(kernels) {}

    void process(float* stereo, size_t frames, StreamEq* eq = nullptr) {
        processConvolved(stereo, frames, eq, [&](size_t, const float* mid, const float* side) {
            return std::array<float, 3>{filter(mid, kernels_.center), filter(mid, kernels_.crossfeed),
                                        filter(side, kernels_.surround)};
        });
    }

    template<class Convolution>
    void processConvolved(float* stereo, size_t frames, StreamEq* eq, Convolution wet) {
        for (size_t i = 0; i < frames; ++i) {
            if (widthFrames_ == 19200) {
                updateWidth();
                widthFrames_ = 0;
            }
            const float left = stereo[i * 2], right = stereo[i * 2 + 1];
            mid_[pos_] = mid_[pos_ + ring] = (left + right) * .5f;
            side_[pos_] = side_[pos_ + ring] = (left - right) * .5f;
            const double direct = side_[pos_ + latency];
            const double high = (direct - previousDry_ + (1 - hp_) * high_) / (1 + hp_);
            low_ = (lp_ * (high + high_) + (1 - lp_) * low_) / (1 + lp_);
            high_ = high;
            previousDry_ = direct;
            reflection_[pos_] = static_cast<float>(low_);
            const double room = .16 * low_ + .069 * delay(.0113 * 48000) - .042 * delay(.0187 * 48000);
            const auto filtered = wet(i, mid_.data() + pos_, side_.data() + pos_);
            double center = filtered[0];
            double side = direct + filtered[1] + sideGain_ * filtered[2];
            if (eq) eq->apply(center, side, mid_[pos_], side_[pos_]);
            side += roomGain_ * room;
            stereo[2 * i] = static_cast<float>(.70 * (center + side));
            stereo[2 * i + 1] = static_cast<float>(.70 * (center - side));
            sideGain_ += (sideTarget_ - sideGain_) * sideStep_;
            roomGain_ += (roomTarget_ - roomGain_) * roomStep_;
            pos_ = (pos_ + ring - 1) % ring;
            ++widthFrames_;
        }
    }

private:
    static constexpr size_t ring = 4096;
    const Kernels& kernels_;
    std::array<float, 2 * ring> mid_{}, side_{};
    std::array<float, ring> reflection_{};
    size_t pos_ = 0;
    int widthFrames_ = 0;
    const double hp_ = std::tan(3.141592653589793 * 390 / 48000);
    const double lp_ = std::tan(3.141592653589793 * 6100 / 48000);
    const double sideStep_ = -std::expm1(-1. / 96000), roomStep_ = -std::expm1(-1. / 52800);
    double previousDry_ = 0, high_ = 0, low_ = 0;
    double sideGain_ = .40, sideTarget_ = .40, roomGain_ = 1, roomTarget_ = 1;

    template<size_t N> static float filter(const float* input, const std::array<float, N>& kernel) {
        double sum = 0;
        for (size_t i = 0; i < N; ++i) sum += input[i] * kernel[i];
        return static_cast<float>(sum);
    }

    double delay(double samples) const {
        const auto whole = static_cast<size_t>(samples);
        const auto near = reflection_[(pos_ + whole) % ring];
        const auto far = reflection_[(pos_ + whole + 1) % ring];
        return near + (far - near) * (samples - whole);
    }

    void updateWidth() {
        double midPower = 0, sidePower = 0;
        for (size_t i = 1; i <= 2048; ++i) {
            const float mid = mid_[pos_ + i], side = side_[pos_ + i];
            midPower += mid * mid;
            sidePower += side * side;
        }
        if (midPower + sidePower < .00015) return;
        const double width = std::clamp((sidePower / (sidePower + midPower) - .1) / .3, 0., 1.);
        sideTarget_ = .53 - .22 * width;
        roomTarget_ = 1.10 - .28 * width;
    }
};
}
