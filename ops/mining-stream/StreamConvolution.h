#pragma once

#include "FrozenStage.h"
#include <complex>

namespace mining {
// Overlap-add FIR for the three frozen kernels. All filter tails, the width
// envelope, room delays and EQ belong to the same continuous renderer.
class StreamConvolution {
    using Complex = std::complex<double>;
    static constexpr size_t block = 4096, n = 8192;
    using Spectrum = std::array<Complex, n>;
    Spectrum centerCross_{}, surround_{}, input_{}, centerCrossOut_{}, surroundOut_{};
    std::array<Complex, n / 2> roots_{};
    std::array<size_t, n> reverse_{};
    static constexpr size_t tail = 2546 - 1;
    std::array<Complex, tail> midTail_{};
    std::array<double, tail> sideTail_{};

    void fft(Spectrum& data, bool inverse = false) {
        for (size_t i = 0; i < n; ++i) if (i < reverse_[i]) std::swap(data[i], data[reverse_[i]]);
        for (size_t step = 2; step <= n; step *= 2) {
            const auto half = step / 2;
            for (size_t base = 0; base < n; base += step) {
                for (size_t j = 0; j < half; ++j) {
                    const auto root = roots_[j * (n / step)];
                    const auto a = data[base+j], b = data[base+j+half] * (inverse ? std::conj(root) : root);
                    data[base+j] = a+b;
                    data[base+j+half] = a-b;
                }
            }
        }
    }
public:
    explicit StreamConvolution(const Kernels& k) {
        for (size_t i = 0; i < roots_.size(); ++i) roots_[i] = std::polar(1., -2 * std::acos(-1.) * i / n);
        for (size_t i = 1; i < n; ++i) reverse_[i] = reverse_[i >> 1] / 2 + (i & 1) * (n / 2);
        for (size_t i = 0; i < k.center.size(); ++i) centerCross_[i] = Complex(k.center[i], k.crossfeed[i]) / double(n);
        for (size_t i = 0; i < k.surround.size(); ++i) surround_[i] = k.surround[i] / double(n);
        fft(centerCross_);
        fft(surround_);
    }
    void process(FrozenStage& stage, StreamEq& eq, float* pcm, size_t frames) {
        while (frames) {
            const size_t count = std::min(frames, block);
            for (size_t i = 0; i < count; ++i) {
                const auto l = pcm[2*i], r = pcm[2*i+1];
                input_[i] = {(l+r)*.5f, (l-r)*.5f};
            }
            std::fill(input_.begin()+count, input_.end(), Complex{});
            fft(input_);
            for (size_t k = 0; k < n; ++k) {
                const auto a = input_[k], b = std::conj(input_[(n-k)%n]);
                centerCrossOut_[k] = (a+b) * .5 * centerCross_[k];
                surroundOut_[k] = (a-b) * Complex(0, -.5) * surround_[k];
            }
            fft(centerCrossOut_, true);
            fft(surroundOut_, true);
            for (size_t i = 0; i < tail; ++i) {
                centerCrossOut_[i] += midTail_[i];
                surroundOut_[i] += sideTail_[i];
            }
            stage.processConvolved(pcm, count, &eq, [&](size_t i, const float*, const float*) {
                return std::array<float, 3>{float(centerCrossOut_[i].real()), float(centerCrossOut_[i].imag()),
                                            float(surroundOut_[i].real())};
            });
            for (size_t i = 0; i < tail; ++i) {
                midTail_[i] = centerCrossOut_[count+i];
                sideTail_[i] = surroundOut_[count+i].real();
            }
            frames -= count;
            pcm += 2*count;
        }
    }
};
}
