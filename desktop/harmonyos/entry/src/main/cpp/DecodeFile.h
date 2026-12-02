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
