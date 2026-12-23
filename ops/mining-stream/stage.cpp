#include "InEarStage.h"
#include "VocalBlend.h"
#include <cstdio>
#include <charconv>
#include <cstdint>
#include <cstring>

// Input is interleaved 48 kHz float32 stereo. Output is little-endian PCM24.
int main(int argc, char** argv) {
    // The local audition tool may supply an already enhanced mix. Both
    // versions compensate their actual delay, including at the end of a song.
    const bool preblended = argc >= 3 && std::strcmp(argv[argc-1], "--preblended") == 0;
    const int args = argc - int(preblended);
    if (args != 2 && args != 3) return 1;
    // Accept the previous CLI for existing probes. Its first argument
    // identified the old spatial kernels, which v5 no longer convolves.
    if (args == 3) {
        FILE* legacy = std::fopen(argv[1], "rb");
        if (!legacy) return 1;
        std::fclose(legacy);
    }
    const char* arg = argv[args - 1];
    const char* end = arg + std::strlen(arg);
    long target = 0;
    const auto parsed = std::from_chars(arg, end, target);
    if (parsed.ec != std::errc{} || parsed.ptr != end || target < 1 || target > 48000L * 1200) return 1;
    mining::InEarStage stage;
    mining::VocalBlend vocals;
    std::array<float, 4096 * 2> block{};
    long input = 0, written = 0, skip = mining::InEarStage::latency + (preblended ? 0 : mining::VocalBlend::latency);
    auto emit = [&](long frames) {
        if (!preblended) vocals.process(block.data(), frames);
        stage.process(block.data(), frames);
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
    while (const size_t bytes = std::fread(block.data(), 1, sizeof(block), stdin)) {
        if (bytes % (2 * sizeof(float))) return 1;
        const long frames = static_cast<long>(bytes / (2 * sizeof(float)));
        // Check bits before DSP. Under -ffast-math the compiler can assume
        // isfinite(float) is always true. A NaN would poison all later frames.
        for (long i = 0; i < 2 * frames; ++i) {
            uint32_t bits;
            std::memcpy(&bits, &block[i], sizeof(bits));
            if ((bits & 0x7f800000U) == 0x7f800000U) return 1;
        }
        // A decoder can supply trailing encoder padding beyond the advertised
        // duration. Drain it (within the tolerance), but never let lookahead
        // see content the listener won't receive. Flush both paths to silence.
        const long keep = std::clamp(target - input, 0L, frames);
        input += frames;
        if (input > target + 48000 || (keep && !emit(keep))) return 1;
    }
    if (std::ferror(stdin) || !input || std::abs(target - input) > 48000) return 1;
    while (written < target) {
        block.fill(0);
        if (!emit(std::min<long>(4096, target - written + skip))) return 1;
    }
    return std::fflush(stdout) == 0 ? 0 : 1;
}
