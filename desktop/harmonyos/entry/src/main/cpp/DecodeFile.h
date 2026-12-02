#pragma once
#include "FrozenStage.h"
#include <atomic>
#include <cstdint>

namespace mining {
// The caller keeps its already-authorized fd open until the worker returns.
class PcmSink {
public:
    virtual bool configure(int sampleRate, int channels) = 0;
    virtual bool emit(const float* interleaved, size_t frames) = 0;
    virtual ~PcmSink() = default;
};
enum class DecodeResult { ended, cancelled, unsupported, failed };
DecodeResult decodeFile(int fd, int64_t offset, int64_t length, const Kernels* kernels,
                        PcmSink& output, const std::atomic_bool& cancelled);
DecodeResult playAuthorizedFile(int fd, int64_t offset, int64_t length, const Kernels* kernels,
                                const std::atomic_bool& cancelled);
}

namespace mining {
struct StreamControl {
    std::atomic_bool cancelled{false}, ready{false}, outputEnabled{false}, interrupted{false};
    std::atomic<int64_t> positionMs{0}, resumeMs{-1}, heardMs{0};
    int64_t startMs = 0;
    float volume = 1;
    void observeHead(int64_t hardwareFrame, int64_t deliveredFrames, int rate) {
        if (hardwareFrame < 0) return;
        heardMs = std::min(hardwareFrame, deliveredFrames) * 1000 / rate;
        positionMs = startMs + heardMs.load();
    }
};
DecodeResult decodeStream(char* url, const Kernels* kernels, bool eq, PcmSink& sink, StreamControl& control);
DecodeResult playStream(char* url, const Kernels* kernels, bool eq, StreamControl& control);
}
