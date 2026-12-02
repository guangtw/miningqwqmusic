#include "DecodeFile.h"
#include <ohaudio/native_audiorenderer.h>
#include <ohaudio/native_audiostreambuilder.h>
#include <chrono>
#include <cstring>
#include <thread>

namespace mining {
using namespace std::chrono;
class Renderer final : public PcmSink {
    // Single producer (decoder) and single consumer (system audio callback).
    std::array<float, 65536> ring_{};
    std::atomic<uint64_t> read_{0}, write_{0};
    const std::atomic_bool& cancel_;
    OH_AudioRenderer* renderer_ = nullptr;
    int channels_ = 0;
    bool started_ = false;

    static int32_t render(OH_AudioRenderer*, void* context, void* buffer, int32_t bytes) {
        auto& self = *static_cast<Renderer*>(context);
        if (self.cancel_.load() || bytes <= 0) return 0;
        const auto read = self.read_.load();
        size_t count = std::min<size_t>(bytes / sizeof(float), self.write_.load() - read);
        count -= count % self.channels_;
        const size_t index = read % self.ring_.size();
        const size_t first = std::min(count, self.ring_.size() - index);
        auto dest = static_cast<float*>(buffer);
        std::copy_n(self.ring_.data()+index, first, dest);
        std::copy_n(self.ring_.data(), count-first, dest+first);
        self.read_.store(read+count);
        return static_cast<int32_t>(count*sizeof(float));
    }

    bool start() {
        if (!started_) started_ = OH_AudioRenderer_Start(renderer_) == AUDIOSTREAM_SUCCESS;
        return started_;
    }

public:
    explicit Renderer(const std::atomic_bool& cancel) : cancel_(cancel) {}
    ~Renderer() override {
        if (started_) OH_AudioRenderer_Stop(renderer_);
        if (renderer_) OH_AudioRenderer_Release(renderer_);
    }
    bool configure(int rate, int channels) override {
        channels_ = channels;
        OH_AudioStreamBuilder* builder = nullptr;
        if (OH_AudioStreamBuilder_Create(&builder, AUDIOSTREAM_TYPE_RENDERER) != AUDIOSTREAM_SUCCESS) return false;
        const bool ok = OH_AudioStreamBuilder_SetSamplingRate(builder, rate) == AUDIOSTREAM_SUCCESS &&
            OH_AudioStreamBuilder_SetChannelCount(builder, channels) == AUDIOSTREAM_SUCCESS &&
            OH_AudioStreamBuilder_SetSampleFormat(builder, AUDIOSTREAM_SAMPLE_F32LE) == AUDIOSTREAM_SUCCESS &&
            OH_AudioStreamBuilder_SetRendererInfo(builder, AUDIOSTREAM_USAGE_MUSIC) == AUDIOSTREAM_SUCCESS &&
            OH_AudioStreamBuilder_SetRendererWriteDataCallbackAdvanced(builder, render, this) == AUDIOSTREAM_SUCCESS &&
            OH_AudioStreamBuilder_GenerateRenderer(builder, &renderer_) == AUDIOSTREAM_SUCCESS;
        OH_AudioStreamBuilder_Destroy(builder);
        return ok;
    }
    bool emit(const float* src, size_t frames) override {
        size_t pending = frames * channels_;
        auto progress = steady_clock::now();
        while (pending && !cancel_.load()) {
            const auto write = write_.load();
            const size_t space = ring_.size() - (write - read_.load());
            const size_t index = write % ring_.size();
            const size_t count = std::min({pending, space, ring_.size()-index});
            if (count) {
                std::copy_n(src, count, ring_.data()+index);
                write_.store(write+count);
                src += count;
                pending -= count;
                progress = steady_clock::now();
            } else {
                if (steady_clock::now()-progress > seconds(3)) return false;
                std::this_thread::sleep_for(milliseconds(2));
            }
            if (write_.load() >= 2048u * channels_ && !start()) return false;
        }
        return !cancel_.load();
    }
    bool drain() {
        if (!renderer_ || !write_.load() || !start()) return false;
        const auto until = steady_clock::now() + seconds(4);
        while (!cancel_.load() && steady_clock::now() < until) {
            int64_t frame = 0, ns = 0;
            if (OH_AudioRenderer_GetTimestamp(renderer_, CLOCK_MONOTONIC, &frame, &ns) == AUDIOSTREAM_SUCCESS &&
                frame >= static_cast<int64_t>(write_.load()/channels_)) return true;
            std::this_thread::sleep_for(milliseconds(5));
        }
        return false;
    }
};

DecodeResult playAuthorizedFile(int fd, int64_t offset, int64_t length, const Kernels* kernels,
                                const std::atomic_bool& cancel) {
    Renderer output(cancel);
    auto result = decodeFile(fd, offset, length, kernels, output, cancel);
    if (result == DecodeResult::ended && !output.drain()) result = DecodeResult::failed;
    return cancel.load() ? DecodeResult::cancelled : result;
}
}
