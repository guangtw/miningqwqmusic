#include "../../../ops/mining-stream/FrozenStage.h"
#include <cstdio>
#include <vector>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <algorithm>

// Compare PCM from the repository's independent frozen renderer with the
// exact processing class used by the HarmonyOS decode worker.
template <typename T> bool readBank(std::istream& input, T& values) {
    uint32_t n = 0;
    return input.read(reinterpret_cast<char*>(&n), sizeof(n)) && n == values.size() &&
        input.read(reinterpret_cast<char*>(values.data()), sizeof(float) * n);
}

int main(int argc, char** argv) {
    if (argc != 4) return 2;
    std::ifstream bank(argv[1], std::ios::binary), input(argv[2], std::ios::binary), reference(argv[3], std::ios::binary);
    mining::Kernels kernels;
    if (!readBank(bank, kernels.center) || !readBank(bank, kernels.crossfeed) ||
        !readBank(bank, kernels.surround) || !input || !reference) return 2;
    mining::FrozenStage stage(kernels);
    std::array<int16_t, 768> s16{};
    std::array<float, 768> samples{}, expected{};
    double maxError = 0;
    size_t total = 0, tail = mining::FrozenStage::latency;
    while (true) {
        input.read(reinterpret_cast<char*>(s16.data()), sizeof(s16));
        const size_t bytes = input.gcount();
        if (bytes % 4) return 2;
        size_t frames = bytes / 4;
        if (!frames) {
            if (!tail) break;
            frames = std::min(tail, samples.size()/2);
            tail -= frames;
            samples.fill(0);
        } else {
            total += frames;
            for (size_t i = 0; i < 2*frames; ++i) samples[i] = s16[i] / 32768.f;
        }
        stage.process(samples.data(), frames);
        if (!reference.read(reinterpret_cast<char*>(expected.data()), frames * 2 * sizeof(float))) return 2;
        for (size_t i = 0; i < 2*frames; ++i) {
            if (!std::isfinite(samples[i]) || !std::isfinite(expected[i])) return 1;
            maxError = std::max(maxError, std::abs(double(samples[i])-expected[i]));
        }
    }
    std::cout << argv[2] << " frames=" << total << " maxError=" << maxError << std::endl;
    return (total && reference.peek() == EOF && maxError < .00001) ? 0 : 1;
}
