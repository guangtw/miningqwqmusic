#pragma once
#include <array>
#include <cmath>
#include <vector>

namespace mining {
// Convert decoded stereo to the frozen kernel bank's clock. The polyphase low-pass
// suppresses aliases on downsampling and retains its phase across codec buffers.
class Stereo48k {
    static constexpr int taps = 32, phases = 256;
    std::array<std::array<float, taps>, phases> coefficients_{};
    std::array<std::array<float, 2>, taps> ring_{};
    int rate_, index_ = 0, phase_ = 0;

public:
    explicit Stereo48k(int rate) : rate_(rate) {
        const double cutoff = std::min(1., 48000. / rate);
        for (int p = 0; p < phases; ++p) {
            double sum = 0;
            for (int k = 0; k < taps; ++k) {
                const double x = k - (taps / 2 - 1) - double(p) / phases;
                const double sinc = std::abs(x) < 1e-10 ? cutoff : std::sin(M_PI * cutoff * x) / (M_PI * x);
                coefficients_[p][k] = sinc * (.5 + .5 * std::cos(M_PI * x / (taps / 2)));
                sum += coefficients_[p][k];
            }
            for (auto &weight : coefficients_[p])
                weight /= sum;
        }
    }
    void convert(const float *input, size_t frames, std::vector<float> &output) {
        output.clear();
        if (rate_ == 48000) {
            output.assign(input, input + 2 * frames);
            return;
        }
        for (size_t i = 0; i < frames; ++i) {
            index_ = (index_ + 1) % taps;
            ring_[index_] = {input[2 * i], input[2 * i + 1]};
            phase_ += 48000;
            while (phase_ >= rate_) {
                phase_ -= rate_;
                const auto &weights = coefficients_[phase_ * phases / 48000];
                float left = 0, right = 0;
                for (int k = 0; k < taps; ++k) {
                    const auto &frame = ring_[(index_ + taps - k) % taps];
                    left += frame[0] * weights[k];
                    right += frame[1] * weights[k];
                }
                output.push_back(left);
                output.push_back(right);
            }
        }
    }
};
} // namespace mining
