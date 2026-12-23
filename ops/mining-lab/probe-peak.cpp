#include "PeakGuard.h"
#include <cstdio>

// Float-to-float harness, with no saturation, rounding or spectral processing.
int main() {
    mining::PeakGuard guard;
    int skip = guard.latency;
    auto emit = [&](float left, float right) {
        guard.process(left, right);
        if (skip) {
            --skip;
            return true;
        }
        const float out[] = {left, right};
        return std::fwrite(out, sizeof(float), 2, stdout) == 2;
    };
    float frame[2];
    while (std::fread(frame, sizeof(float), 2, stdin) == 2)
        if (!emit(frame[0], frame[1])) return 1;
    for (int k = 0; k < guard.latency; ++k)
        if (!emit(0, 0)) return 1;
    return std::ferror(stdin) || std::fflush(stdout) != 0;
}
