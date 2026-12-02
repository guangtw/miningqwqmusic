#include "DecodeFile.h"
#include "MemberPcm.h"
#include <cstring>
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
        const auto encoding = integer(f.get(), OH_MD_KEY_AUDIO_SAMPLE_FORMAT);
        if (encoding != SAMPLE_S24LE && encoding != SAMPLE_S32LE && encoding != SAMPLE_F32LE)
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

static DecodeResult decode(Decoder& d, const Kernels* kernels, bool eq, int64_t startMs,
                           PcmSink& output, const std::atomic_bool& cancelled, StreamControl* live = nullptr) {
    if (!d.source) return DecodeResult::failed;
    d.demuxer = OH_AVDemuxer_CreateWithSource(d.source);
    if (!d.demuxer) return DecodeResult::failed;
    const int track = selectAudio(d);
    if (track < 0) return DecodeResult::unsupported;
    const int64_t prerollMs = std::max<int64_t>(0, startMs - 400);
    if (prerollMs > 0 && OH_AVDemuxer_SeekToTime(d.demuxer, prerollMs, SEEK_MODE_PREVIOUS_SYNC) != AV_ERR_OK)
        return DecodeResult::failed;
    std::unique_ptr<MemberPcm> processor;
    int format = -1, sampleBytes = 0;
    int channels = 0, rate = 0;
    bool inputEnded = false, emitted = false;
    std::vector<float> pcm;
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
            const int encoding = integer(f.get(), OH_MD_KEY_AUDIO_SAMPLE_FORMAT);
            const int width = encoding == SAMPLE_S16LE ? 2 : encoding == SAMPLE_S24LE ? 3 :
                encoding == SAMPLE_S32LE || encoding == SAMPLE_F32LE ? 4 : 0;
            if (sr <= 0 || (ch != 1 && ch != 2) || !width ||
                (channels && (rate != sr || channels != ch || format != encoding))) return DecodeResult::unsupported;
            if (!channels) {
                if (kernels || eq) {
                    if (ch != 2 || sr < 8000 || sr > 192000) return DecodeResult::unsupported;
                    processor = std::make_unique<MemberPcm>(sr, kernels, eq);
                }
                if (!output.configure(processor ? 48000 : sr, ch)) return DecodeResult::failed;
            }
            format = encoding;
            sampleBytes = width;
            rate = sr;
            channels = ch;
            if (rc == AV_ERR_STREAM_CHANGED) continue;
        }
        auto b = OH_AudioCodec_GetOutputBuffer(d.codec, index);
        OH_AVCodecBufferAttr attr{};
        if (!b || OH_AVBuffer_GetBufferAttr(b, &attr) != AV_ERR_OK || attr.offset < 0 || attr.size < 0 ||
            int64_t(attr.offset) + attr.size > OH_AVBuffer_GetCapacity(b) || attr.size % (sampleBytes * channels))
            return DecodeResult::failed;
        pcm.resize(attr.size / sampleBytes);
        if (attr.size) {
            const uint8_t* src = OH_AVBuffer_GetAddr(b);
            if (!src) return DecodeResult::failed;
            src += attr.offset;
            for (size_t i = 0; i < pcm.size(); ++i) {
                if (format == SAMPLE_F32LE) {
                    std::memcpy(&pcm[i], src, sizeof(float));
                    if (!std::isfinite(pcm[i])) return DecodeResult::failed;
                } else {
                    int32_t signedSample = 0;
                    // Harmony targets are little endian. Left-align 16/24/32-bit PCM
                    // in a signed word to preserve its sign and full-scale value.
                    std::memcpy(reinterpret_cast<uint8_t*>(&signedSample) + 4 - sampleBytes, src, sampleBytes);
                    pcm[i] = static_cast<float>(signedSample / 2147483648.);
                }
                src += sampleBytes;
            }
        }
        if (OH_AudioCodec_FreeOutputBuffer(d.codec, index) != AV_ERR_OK) return DecodeResult::failed;
        const size_t available = pcm.size() / channels;
        const size_t skip = prerollMs > 0 && attr.pts < prerollMs * 1000
            ? std::min<int64_t>(available, ((prerollMs * 1000 - attr.pts) * rate + 999999) / 1000000) : 0;
        const size_t frames = available - skip;
        if (frames) {
            const auto* input = pcm.data() + skip * channels;
            if (processor) {
                const auto& block = processor->process(input, frames);
                const int64_t firstUs = attr.pts + static_cast<int64_t>(skip) * 1000000 / rate;
                const size_t dropped = !emitted && startMs > 0 && firstUs < startMs * 1000
                    ? std::min<int64_t>(block.size()/2, ((startMs * 1000 - firstUs)*48 + 999)/1000) : 0;
                if (block.size()/2 > dropped) {
                    if (!emitted && live) {
                        live->startMs = std::max(startMs, firstUs / 1000);
                        live->positionMs = live->startMs;
                    }
                    emitted = true;
                    if (!output.emit(block.data() + 2*dropped, block.size()/2 - dropped)) return DecodeResult::cancelled;
                }
            } else if (!output.emit(input, frames)) return DecodeResult::cancelled;
        }
        if (attr.flags & AVCODEC_BUFFER_FLAGS_EOS) {
            if (processor) {
                const auto& tail = processor->finish();
                if (!tail.empty() && !output.emit(tail.data(), tail.size()/2)) return DecodeResult::cancelled;
            }
            return DecodeResult::ended;
        }
    }
    return DecodeResult::cancelled;
}

DecodeResult decodeFile(int fd, int64_t offset, int64_t length, const Kernels* kernels,
                        PcmSink& output, const std::atomic_bool& cancelled) {
    Decoder d;
    if (fd < 0 || offset < 0 || length <= 0) return DecodeResult::failed;
    d.source = OH_AVSource_CreateWithFD(fd, offset, length);
    return decode(d, kernels, false, 0, output, cancelled);
}

DecodeResult decodeStream(char* url, const Kernels* kernels, bool eq, PcmSink& output, StreamControl& control) {
    Decoder d;
    d.source = OH_AVSource_CreateWithURI(url);
    return decode(d, kernels, eq, control.startMs, output, control.cancelled, &control);
}
}
