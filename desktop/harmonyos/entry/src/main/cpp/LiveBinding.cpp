#include "DecodeFile.h"
#include <cmath>
#include <cstring>
#include <memory>
#include <napi/native_api.h>
#include <string>

namespace {
struct LiveJob {
    int32_t id{};
    bool mining{}, eq{};
    mining::StreamControl control;
    mining::Kernels bank;
    mining::DecodeResult result{};
    std::string url;
    napi_async_work work{};
    napi_deferred deferred{};
};
// Only the ArkTS thread reads or changes ownership. Workers retain their job
// until completion even if a network read outlives a seek or queue replacement.
LiveJob *current = nullptr;
void execute(napi_env, void *data) {
    auto &job = *static_cast<LiveJob *>(data);
    if (!job.control.cancelled)
        job.result = mining::playStream(job.url.data(), job.mining ? &job.bank : nullptr, job.eq, job.control);
}
void complete(napi_env env, napi_status status, void *data) {
    std::unique_ptr<LiveJob> job(static_cast<LiveJob *>(data));
    if (current == job.get())
        current = nullptr;
    napi_value result, position, statusValue;
    const char *state = job->control.interrupted ? "paused"
                        : !job->control.cancelled && status == napi_ok && job->result == mining::DecodeResult::ended
                            ? "ended"
                            : "error";
    napi_create_object(env, &result);
    napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &statusValue);
    napi_create_int64(env, job->control.positionMs, &position);
    napi_set_named_property(env, result, "state", statusValue);
    napi_set_named_property(env, result, "position", position);
    napi_resolve_deferred(env, job->deferred, result);
    napi_delete_async_work(env, job->work);
}
napi_value stream(napi_env env, napi_callback_info info) {
    size_t argc = 7, length = 0, bytes = 0;
    napi_value args[7], promise, name;
    auto job = std::make_unique<LiveJob>();
    void *bank = nullptr;
    double volume;
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 7 ||
        napi_get_value_int32(env, args[0], &job->id) != napi_ok ||
        napi_get_value_string_utf8(env, args[1], nullptr, 0, &length) != napi_ok || length > 8192 ||
        napi_get_value_int64(env, args[2], &job->control.startMs) != napi_ok || job->control.startMs < 0 ||
        job->control.startMs > 86400000 || napi_get_value_double(env, args[3], &volume) != napi_ok ||
        !std::isfinite(volume) || volume < 0 || volume > 1 ||
        napi_get_arraybuffer_info(env, args[4], &bank, &bytes) != napi_ok ||
        napi_get_value_bool(env, args[5], &job->mining) != napi_ok ||
        napi_get_value_bool(env, args[6], &job->eq) != napi_ok || (!job->mining && !job->eq) ||
        (job->mining && (!bank || bytes != (1825 + 1825 + 2546) * 4))) {
        napi_throw_error(env, nullptr, "invalid_stream");
        return nullptr;
    }
    job->url.resize(length + 1);
    if (napi_get_value_string_utf8(env, args[1], job->url.data(), length + 1, &bytes) != napi_ok ||
        length != bytes) {
        napi_throw_error(env, nullptr, "invalid_source");
        return nullptr;
    }
    job->url.resize(length);
    job->control.positionMs = job->control.startMs;
    job->control.volume = static_cast<float>(volume);
    if (job->mining) {
        auto data = static_cast<const char *>(bank);
        for (auto band : {std::make_pair(job->bank.center.data(), job->bank.center.size()),
                          std::make_pair(job->bank.crossfeed.data(), job->bank.crossfeed.size()),
                          std::make_pair(job->bank.surround.data(), job->bank.surround.size())}) {
            std::memcpy(band.first, data, band.second * sizeof(float));
            data += band.second * sizeof(float);
        }
    }
    if (napi_create_promise(env, &job->deferred, &promise) != napi_ok ||
        napi_create_string_utf8(env, "memberStream", NAPI_AUTO_LENGTH, &name) != napi_ok ||
        napi_create_async_work(env, nullptr, name, execute, complete, job.get(), &job->work) != napi_ok ||
        napi_queue_async_work(env, job->work) != napi_ok) {
        if (job->work)
            napi_delete_async_work(env, job->work);
        napi_throw_error(env, nullptr, "stream_unavailable");
        return nullptr;
    }
    if (current)
        current->control.cancelled = true;
    current = job.release();
    return promise;
}

napi_value streamControl(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3], result;
    int32_t id, action;
    int64_t position = -1;
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc >= 2 &&
        napi_get_value_int32(env, args[0], &id) == napi_ok &&
        napi_get_value_int32(env, args[1], &action) == napi_ok && current && current->id == id) {
        if (action == 1) {
            int64_t resume;
            if (argc == 3 && napi_get_value_int64(env, args[2], &resume) == napi_ok && resume >= 0 &&
                resume <= 86400000)
                current->control.resumeMs = resume;
            current->control.outputEnabled = true;
        }
        if (action == 2)
            current->control.cancelled = true;
        if (current->control.ready)
            position = action == 3 ? current->control.heardMs.load() : current->control.positionMs.load();
    }
    napi_create_int64(env, position, &result);
    return result;
}
} // namespace
void registerMemberStream(napi_env env, napi_value exports) {
    napi_property_descriptor methods[] = {
        {"stream", nullptr, stream, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"streamControl", nullptr, streamControl, nullptr, nullptr, nullptr, napi_default, nullptr}};
    napi_define_properties(env, exports, 2, methods);
}
