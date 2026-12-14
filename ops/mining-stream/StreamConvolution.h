#pragma once

#include "InEarStage.h"
#include "Radix2.h"
#include <complex>

namespace mining {
// Overlap-add FIR for the three frozen kernels. All filter tails, the spatial
// analysis, room delays and EQ belong to the same continuous renderer.
class StreamConvolution {
    using Complex = std::complex<double>;
    static constexpr size_t block = 4096, n = 8192;
    using Spectrum = std::array<Complex, n>;
    Spectrum centerCross_{}, surround_{}, input_{}, centerCrossOut_{}, surroundOut_{};
    Radix2<n> fft_;
    static constexpr size_t tail = 2546 - 1;
    std::array<Complex, tail> midTail_{};
    std::array<double, tail> sideTail_{};

public:
    explicit StreamConvolution(const Kernels& k) {
        for (size_t i = 0; i < k.center.size(); ++i) centerCross_[i] = Complex(k.center[i], k.crossfeed[i]) / double(n);
        for (size_t i = 0; i < k.surround.size(); ++i) surround_[i] = k.surround[i] / double(n);
        fft_(centerCross_);
        fft_(surround_);
    }
    void process(InEarStage& stage, StreamEq& eq, float* pcm, size_t frames) {
        while (frames) {
            const size_t count = std::min(frames, block);
            for (size_t i = 0; i < count; ++i) {
                const auto l = pcm[2*i], r = pcm[2*i+1];
                input_[i] = {(l+r)*.5f, (l-r)*.5f};
            }
            std::fill(input_.begin()+count, input_.end(), Complex{});
            fft_(input_);
            for (size_t k = 0; k < n; ++k) {
                const auto a = input_[k], b = std::conj(input_[(n-k)%n]);
                centerCrossOut_[k] = (a+b) * .5 * centerCross_[k];
                surroundOut_[k] = (a-b) * Complex(0, -.5) * surround_[k];
            }
            fft_(centerCrossOut_, true);
            fft_(surroundOut_, true);
            for (size_t i = 0; i < tail; ++i) {
                centerCrossOut_[i] += midTail_[i];
                surroundOut_[i] += sideTail_[i];
            }
            stage.processConvolved(pcm, count, eq, [&](size_t i) {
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
