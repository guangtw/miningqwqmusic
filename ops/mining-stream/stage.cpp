#include "StreamConvolution.h"
#include "VocalBlend.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>

// Input is interleaved 48 kHz float32 stereo. Output is little-endian PCM24.
int main(int argc, char** argv) {
    // The local audition tool supplies an already enhanced mix. Session
    // playback always uses the default streaming estimator.
    const bool preblended = argc == 4 && std::strcmp(argv[3], "--preblended") == 0;
    if (argc != 3 && !preblended) return 1;
    const long target = std::atol(argv[2]);
    if (target < 1 || target > 48000L * 1200) return 1;
    mining::Kernels bank;
    FILE* kernels = std::fopen(argv[1], "rb");
    if (!kernels) return 1;
    for (auto part : {std::make_pair(bank.center.data(), bank.center.size()),
                      std::make_pair(bank.crossfeed.data(), bank.crossfeed.size()),
                      std::make_pair(bank.surround.data(), bank.surround.size())}) {
        if (std::fread(part.first, sizeof(float), part.second, kernels) != part.second) return 1;
    }
    std::fclose(kernels);
    mining::InEarStage stage;
    mining::VocalBlend vocals;
    mining::StreamEq eq(mining::StreamEq::Profile::InEar);
    mining::StreamConvolution convolution(bank);
    std::array<float, 4096 * 2> block{};
    long input = 0, written = 0, skip = mining::InEarStage::latency + (preblended ? 0 : mining::VocalBlend::latency);
    auto emit = [&](long frames) {
        if (!preblended) vocals.process(block.data(), frames);
        convolution.process(stage, eq, block.data(), frames);
        const long offset = std::min(skip, frames);
        skip -= offset;
        const long count = std::min(target - written, frames - offset);
        written += count;
        std::array<unsigned char, 4096 * 6> pcm;
        for (long i = 0; i < count * 2; ++i) {
            const auto value = static_cast<unsigned>(std::lrint(std::clamp(
                double(block[2 * offset + i]) * 8388608., -8388608., 8388607.)));
            for (int b = 0; b < 3; ++b) pcm[3 * i + b] = (value >> (8 * b)) & 255;
        }
        return std::fwrite(pcm.data(), 6, count, stdout) == size_t(count);
    };
    while (const long frames = std::fread(block.data(), 2 * sizeof(float), 4096, stdin)) {
        input += frames;
        if (input > target + 48000 || !emit(frames)) return 1;
    }
    if (std::ferror(stdin) || std::abs(target - input) > 48000) return 1;
    while (written < target) {
        block.fill(0);
        if (!emit(std::min<long>(4096, target - written + skip))) return 1;
    }
    return std::fflush(stdout) == 0 ? 0 : 1;
}
