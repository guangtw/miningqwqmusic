#include "DecodeFile.h"
#include <multimedia/player_framework/native_avcodec_audiocodec.h>
#include <multimedia/player_framework/native_avdemuxer.h>
#include <multimedia/player_framework/native_avsource.h>
#include <memory>
#include <vector>

namespace mining {
namespace {
struct Decoder {
    OH_AVSource* source = nullptr;
    OH_AVDemuxer* demuxer = nullptr;
    OH_AVCodec* codec = nullptr;
    bool started = false;
    ~Decoder() {
        if (started) OH_AudioCodec_Stop(codec);
        if (codec) OH_AudioCodec_Destroy(codec);
        if (demuxer) OH_AVDemuxer_Destroy(demuxer);
        if (source) OH_AVSource_Destroy(source);
    }
};
using Format = std::unique_ptr<OH_AVFormat, decltype(&OH_AVFormat_Destroy)>;
Format owned(OH_AVFormat* ptr) { return Format(ptr, OH_AVFormat_Destroy); }
int integer(OH_AVFormat* format, const char* key) {
    int32_t value;
    return format && OH_AVFormat_GetIntValue(format, key, &value) ? value : -1;
}

int selectAudio(Decoder& d) {
    auto source = owned(OH_AVSource_GetSourceFormat(d.source));
    const int tracks = integer(source.get(), OH_MD_KEY_TRACK_COUNT);
    for (int i = 0; i < tracks; ++i) {
        auto f = owned(OH_AVSource_GetTrackFormat(d.source, i));
        if (integer(f.get(), OH_MD_KEY_TRACK_TYPE) != MEDIA_TYPE_AUD) continue;
        const char* mime = nullptr;
        if (!OH_AVFormat_GetStringValue(f.get(), OH_MD_KEY_CODEC_MIME, &mime) || !mime) return -1;
        d.codec = OH_AudioCodec_CreateByMime(mime, false);
        if (!d.codec || OH_AVDemuxer_SelectTrackByID(d.demuxer, i) != AV_ERR_OK) return -1;
        OH_AVFormat_SetIntValue(f.get(), OH_MD_KEY_ENABLE_SYNC_MODE, 1);
        OH_AVFormat_SetIntValue(f.get(), OH_MD_KEY_AUDIO_SAMPLE_FORMAT, SAMPLE_S16LE);
        d.started = OH_AudioCodec_Configure(d.codec, f.get()) == AV_ERR_OK &&
                    OH_AudioCodec_Prepare(d.codec) == AV_ERR_OK && OH_AudioCodec_Start(d.codec) == AV_ERR_OK;
        return d.started ? i : -1;
    }
    return -1;
}

bool feed(Decoder& d, int track, bool& eos) {
    uint32_t index;
    const auto rc = OH_AudioCodec_QueryInputBuffer(d.codec, &index, 1000);
    if (rc == AV_ERR_TRY_AGAIN_LATER) return true;
    if (rc != AV_ERR_OK) return false;
    auto b = OH_AudioCodec_GetInputBuffer(d.codec, index);
    OH_AVCodecBufferAttr attr{};
    if (!b || OH_AVDemuxer_ReadSampleBuffer(d.demuxer, track, b) != AV_ERR_OK ||
        OH_AVBuffer_GetBufferAttr(b, &attr) != AV_ERR_OK) return false;
    eos = (attr.flags & AVCODEC_BUFFER_FLAGS_EOS) != 0;
    return OH_AudioCodec_PushInputBuffer(d.codec, index) == AV_ERR_OK;
}
}

DecodeResult decodeFile(int fd, int64_t offset, int64_t length, const Kernels* kernels,
                        PcmSink& output, const std::atomic_bool& cancelled) {
    Decoder d;
    if (fd < 0 || offset < 0 || length <= 0) return DecodeResult::failed;
    d.source = OH_AVSource_CreateWithFD(fd, offset, length);
    if (!d.source) return DecodeResult::failed;
    d.demuxer = OH_AVDemuxer_CreateWithSource(d.source);
    if (!d.demuxer) return DecodeResult::failed;
    const int track = selectAudio(d);
    if (track < 0) return DecodeResult::unsupported;
    int channels = 0, rate = 0;
    bool inputEnded = false;
    int64_t played = 0;
    std::vector<float> pcm;
    std::unique_ptr<FrozenStage> stage;
    while (!cancelled.load()) {
        if (!inputEnded && !feed(d, track, inputEnded)) return DecodeResult::failed;
        uint32_t index;
        const auto rc = OH_AudioCodec_QueryOutputBuffer(d.codec, &index, 2000);
        if (rc == AV_ERR_TRY_AGAIN_LATER) continue;
        if (rc != AV_ERR_OK && rc != AV_ERR_STREAM_CHANGED) return DecodeResult::failed;
        if (!channels || rc == AV_ERR_STREAM_CHANGED) {
            auto f = owned(OH_AudioCodec_GetOutputDescription(d.codec));
            const int sr = integer(f.get(), OH_MD_KEY_AUD_SAMPLE_RATE);
            const int ch = integer(f.get(), OH_MD_KEY_AUD_CHANNEL_COUNT);
            if (sr <= 0 || (ch != 1 && ch != 2) || integer(f.get(), OH_MD_KEY_AUDIO_SAMPLE_FORMAT) != SAMPLE_S16LE ||
                (channels && (rate != sr || channels != ch))) return DecodeResult::unsupported;
            if (!channels && !output.configure(sr, ch)) return DecodeResult::failed;
            rate = sr;
            channels = ch;
            if (rc == AV_ERR_STREAM_CHANGED) continue;
        }
        auto b = OH_AudioCodec_GetOutputBuffer(d.codec, index);
        OH_AVCodecBufferAttr attr{};
        if (!b || OH_AVBuffer_GetBufferAttr(b, &attr) != AV_ERR_OK || attr.offset < 0 || attr.size < 0 ||
            int64_t(attr.offset) + attr.size > OH_AVBuffer_GetCapacity(b) || attr.size % (2 * channels))
            return DecodeResult::failed;
        pcm.resize(attr.size / 2);
        if (attr.size) {
            const uint8_t* src = OH_AVBuffer_GetAddr(b);
            if (!src) return DecodeResult::failed;
            src += attr.offset;
            for (size_t i = 0; i < pcm.size(); ++i) {
                const int v = src[i*2] + (src[i*2+1] << 8);
                pcm[i] = (v >= 32768 ? v - 65536 : v) / 32768.f;
            }
        }
        if (OH_AudioCodec_FreeOutputBuffer(d.codec, index) != AV_ERR_OK) return DecodeResult::failed;
        const size_t frames = pcm.size() / channels;
        if (frames) {
            if (kernels && rate == 48000 && channels == 2) {
                if (!stage) stage = std::make_unique<FrozenStage>(*kernels);
                for (size_t i = 0; i < frames; ++i) {
                    float* frame = pcm.data() + i * 2;
                    const float l = frame[0], r = frame[1];
                    stage->process(frame, 1);
                    const double mix = std::clamp((double(played+i) - 12000) / 3840., 0., 1.);
                    frame[0] = static_cast<float>(l + mix * (frame[0] - l));
                    frame[1] = static_cast<float>(r + mix * (frame[1] - r));
                }
            }
            if (!output.emit(pcm.data(), frames)) return DecodeResult::cancelled;
            played += frames;
        }
        if (attr.flags & AVCODEC_BUFFER_FLAGS_EOS) {
            if (stage && played > 15840) {
                std::array<float, FrozenStage::latency * 2> tail{};
                stage->process(tail.data(), FrozenStage::latency);
                if (!output.emit(tail.data(), FrozenStage::latency)) return DecodeResult::cancelled;
            }
            return DecodeResult::ended;
        }
    }
    return DecodeResult::cancelled;
}
}
