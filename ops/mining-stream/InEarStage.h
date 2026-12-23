#pragma once

#include "PeakGuard.h"
#include "SpectralContrast.h"
#include "ToneControl.h"

namespace mining {
// Use the recording's own stereo cues. No center-to-side send, delayed
// copy or independent left/right gain stages.
class InEarStage {
    ToneControl tone_;
    SpectralContrast contrast_;
    PeakGuard guard_;

public:
    static constexpr int latency = SpectralContrast::latency + PeakGuard::latency;

    void process(float* stereo, size_t frames) {
        // Leave room for the body contour and attacks before limiting.
        // This gain is constant for a whole stream, including seeks.
        constexpr double trim = .718;
        for (size_t i = 0; i < frames; ++i) {
            float& left = stereo[2 * i];
            float& right = stereo[2 * i + 1];
            double mid = (double(left) + right) * .5;
            double side = (double(left) - right) * .5;
            tone_.process(mid, side);
            contrast_.process(mid, side);
            left = static_cast<float>(trim * (mid + side));
            right = static_cast<float>(trim * (mid - side));
            guard_.process(left, right);
        }
    }
};
} // namespace mining
