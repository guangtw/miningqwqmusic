#include "DecodeFile.h"
#include <napi/native_api.h>
#include <atomic>
#include <cmath>
#include <cstring>
#include <memory>
#include <unistd.h>

void registerMemberStream(napi_env env, napi_value exports);
namespace {
struct Job final : mining::PcmSink {
    napi_async_work work{};
    napi_deferred deferred{};
    int input = -1, output = -1;
    int32_t size{}, limit{};
    uint32_t frames{};
    mining::Kernels kernels{};
    std::atomic_bool cancelled{false};
    bool success{};
    ~Job() {
        if (input >= 0) close(input);
        if (output >= 0) close(output);
    }
    bool configure(int rate, int channels) override { return rate == 48000 && channels == 2; }
    bool emit(const float* samples, size_t count) override {
        if (cancelled.load() || count > static_cast<size_t>(limit) - frames) return false;
        for (size_t i = 0; i < count * 2; ++i) if (!std::isfinite(samples[i])) return false;
        auto bytes = reinterpret_cast<const char*>(samples);
        size_t remaining = count * 8;
        while (remaining) {
            const auto n = write(output, bytes, remaining);
            if (n <= 0) return false;
            bytes += n;
            remaining -= static_cast<size_t>(n);
        }
        frames += count;
        return true;
    }
};
// Calls and completion handlers run on the application's ArkTS thread.
Job* current = nullptr;
void execute(napi_env, void* opaque) {
    auto& job = *static_cast<Job*>(opaque);
    job.success = mining::decodeFile(job.input, 0, job.size, &job.kernels, job, job.cancelled) ==
        mining::DecodeResult::ended && job.frames > 15840 + mining::FrozenStage::latency && fsync(job.output) == 0;
}
void complete(napi_env env, napi_status status, void* opaque) {
    std::unique_ptr<Job> job(static_cast<Job*>(opaque));
    if (current == job.get()) current = nullptr;
    napi_value count;
    napi_create_uint32(env, status == napi_ok && job->success && !job->cancelled.load() ? job->frames : 0, &count);
    napi_resolve_deferred(env, job->deferred, count);
    napi_delete_async_work(env, job->work);
}
napi_value render(napi_env env, napi_callback_info info) {
    size_t argc = 5;
    napi_value args[5], promise, label;
    auto job = std::make_unique<Job>();
    int32_t source, dest;
    void* bank = nullptr;
    size_t length = 0;
    if (current || napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 5 ||
        napi_get_value_int32(env, args[0], &source) != napi_ok || napi_get_value_int32(env, args[1], &job->size) != napi_ok ||
        napi_get_value_int32(env, args[2], &dest) != napi_ok || napi_get_value_int32(env, args[3], &job->limit) != napi_ok ||
        napi_get_arraybuffer_info(env, args[4], &bank, &length) != napi_ok || !bank || length != (1825+1825+2546)*4 ||
        source < 0 || dest < 0 || source == dest || job->size <= 0 || job->size > 268435456 ||
        job->limit <= 0 || job->limit > 33554400) {
        napi_throw_error(env, nullptr, "render_unavailable"); return nullptr;
    }
    const char* src = static_cast<const char*>(bank);
    for (auto pair : {std::make_pair(job->kernels.center.data(), job->kernels.center.size()),
                      std::make_pair(job->kernels.crossfeed.data(), job->kernels.crossfeed.size()),
                      std::make_pair(job->kernels.surround.data(), job->kernels.surround.size())}) {
        std::memcpy(pair.first, src, pair.second * sizeof(float));
        src += pair.second * sizeof(float);
    }
    // Keep the authorized input and private staging inode alive if the surface is destroyed.
    job->input = dup(source);
    job->output = dup(dest);
    if (job->input < 0 || job->output < 0 || napi_create_promise(env, &job->deferred, &promise) != napi_ok ||
        napi_create_string_utf8(env, "miningRender", NAPI_AUTO_LENGTH, &label) != napi_ok ||
        napi_create_async_work(env, nullptr, label, execute, complete, job.get(), &job->work) != napi_ok ||
        napi_queue_async_work(env, job->work) != napi_ok) {
        if (job->work) napi_delete_async_work(env, job->work);
        napi_throw_error(env, nullptr, "render_unavailable"); return nullptr;
    }
    current = job.release();
    return promise;
}
napi_value cancel(napi_env env, napi_callback_info) {
    if (current) current->cancelled.store(true);
    napi_value value;
    napi_get_undefined(env, &value);
    return value;
}
napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor methods[] = {
        {"render", nullptr, render, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"cancel", nullptr, cancel, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, 2, methods);
    registerMemberStream(env, exports);
    return exports;
}
napi_module module = {1, 0, nullptr, init, "mining_pcm", nullptr, {nullptr}};
}
extern "C" __attribute__((constructor)) void registerMiningPcm() { napi_module_register(&module); }
