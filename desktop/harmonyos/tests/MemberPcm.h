#pragma once
#include "../../../ops/mining-stream/FrozenStage.h"
#include "../../../ops/mining-stream/StreamEq.h"
#include "StreamFormat.h"
#include <memory>

namespace mining {
// Output is always 48 kHz stereo. Cache rendering and first-play streaming
// use the same converter and spatial stage; only the sink and grant differ.
class MemberPcm {
    Stereo48k converter_;
    std::unique_ptr<FrozenStage> stage_;
    std::unique_ptr<StreamEq> eq_;
    std::vector<float> block_;
    int64_t frames_ = 0;

public:
    MemberPcm(int rate, const Kernels *bank, bool eq) : converter_(rate) {
        if (bank)
            stage_ = std::make_unique<FrozenStage>(*bank);
        if (eq)
            eq_ = std::make_unique<StreamEq>();
    }
    const std::vector<float> &process(const float *input, size_t frames) {
        converter_.convert(input, frames, block_);
        frames = block_.size() / 2;
        if (stage_) {
            size_t i = 0;
            for (; i < frames && frames_ + i < 15840; ++i) {
                float *frame = block_.data() + 2 * i;
                const float l = frame[0], r = frame[1];
                stage_->process(frame, 1, eq_.get());
                const double mix = std::clamp((double(frames_ + i) - 12000) / 3840., 0., 1.);
                frame[0] = l + mix * (frame[0] - l);
                frame[1] = r + mix * (frame[1] - r);
            }
            if (i < frames)
                stage_->process(block_.data() + 2 * i, frames - i, eq_.get());
        }
        if (!stage_ && eq_)
            eq_->process(block_.data(), frames);
        frames_ += frames;
        return block_;
    }
    const std::vector<float> &finish() {
        block_.clear();
        if (stage_ && frames_ > 15840) {
            block_.resize(2 * FrozenStage::latency);
            stage_->process(block_.data(), FrozenStage::latency, eq_.get());
        }
        return block_;
    }
};
} // namespace mining
