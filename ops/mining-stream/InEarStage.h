#pragma once

#include "PeakGuard.h"
#include "SpectralContrast.h"
#include "FrozenStage.h"

namespace mining {

// Band-limit the supplementary room and width paths independently of
// the full-band direct signal, including hard-panned events and stereo bass.
class InEarStage {
    static constexpr int firDelay = FrozenStage::latency;
    struct Split {
        struct Pole {
            double step, value = 0;
            explicit Pole(double hz) : step(-std::expm1(-2 * std::acos(-1.) * hz / 48000)) {}
            double push(double x) { return value += step * (x - value); }
        } bass{165}, body{1550}, air{8400};

        std::array<double, 2> bands(double x) {
            const double lo = bass.push(x), mid = body.push(x);
            return {mid - lo, air.push(x) - mid};
        }
    } midSplit_, sideSplit_;

    Split::Pole roomBass_{210};

    struct Space {
        // The presence band runs out of width sooner on dense mixes.
        const double widthRange;
        double midPower = 0, sidePower = 0, cross = 0, fast = 0;
        double gain = 0;

        double process(double m, double s) {
            // Continuous covariance. A single panned source has S ~ pan * M.
            // Reject that predictable part from the room send, not from the mix.
            static const double average = -std::expm1(-1. / (48000 * .095));
            static const double attack = -std::expm1(-1. / (48000 * .006));
            midPower += average * (m * m - midPower);
            sidePower += average * (s * s - sidePower);
            cross += average * (m * s - cross);
            fast += attack * (m * m + s * s - fast);
            const double energy = midPower + sidePower;
            const double share = sidePower / (energy + 1e-10);
            const double pan = std::clamp(cross / (midPower + 1e-9), -1., 1.);
            const double residual = 1 - std::clamp(cross * pan / (sidePower + 1e-9), 0., 1.);
            // Leave already wide / anti-phase bands alone. A sudden attack
            // drives the room less than the decay that follows it.
            const double space = 1 - StreamEq::smooth((share - .14) / widthRange);
            const double onset = StreamEq::smooth((fast / (energy + 1e-8) - 1.35) / 3.);
            gain = space * residual;
            const double diffuse = gain * (1 - .88 * onset);
            return diffuse * (s - pan * m);
        }
    } lower_{.40}, upper_{.31};

    struct Dry { double mid, side; };
    std::array<Dry, firDelay> direct_{};
    std::array<double, 2048> room_{};
    size_t dryPos_ = 0, roomPos_ = 0;
    SpectralContrast contrast_;
    PeakGuard guard_;

    // All-pass diffusion smears the individual taps of the room return
    // without adding a resonant peak to its magnitude response.
    template<size_t N> struct Diffuser {
        std::array<double, N> history{};
        size_t cursor = 0;
        double push(double x, double g) {
            const double y = history[cursor] - g * x;
            history[cursor] = x + g * y;
            cursor = (cursor + 1) % N;
            return y;
        }
    };
    Diffuser<173> first_;
    Diffuser<251> second_;
    Diffuser<419> scatter_;
    Diffuser<593> far_;

    double reflection(double send) {
        // Keep the extra room off the bass image. The direct bass path is untouched.
        room_[roomPos_] = send - roomBass_.push(send);
        auto tap = [this](size_t age) { return room_[(roomPos_ + room_.size() - age) % room_.size()]; };
        // Early reflections at 8-34 ms. The entire return cancels on mono fold-down.
        const double wet = .132 * tap(383) - .114 * tap(601) + .091 * tap(827)
                         + .076 * tap(1093) - .062 * tap(1303) - .045 * tap(1613);
        roomPos_ = (roomPos_ + 1) % room_.size();
        const double near = second_.push(first_.push(wet, .51), -.47);
        return 1.42 * near + 2.75 * far_.push(scatter_.push(near, -.49), .53);
    }

public:
    static constexpr int latency = firDelay + SpectralContrast::latency + PeakGuard::latency;

    template<class Convolution>
    void processConvolved(float* stereo, size_t frames, StreamEq& eq, Convolution wet) {
        for (size_t i = 0; i < frames; ++i) {
            float& left = stereo[2 * i];
            float& right = stereo[2 * i + 1];
            const auto [m, s] = direct_[dryPos_];
            direct_[dryPos_] = {(left + right) * .5f, (left - right) * .5f};
            dryPos_ = (dryPos_ + 1) % direct_.size();
            const auto [ml, mh] = midSplit_.bands(m);
            const auto [sl, sh] = sideSplit_.bands(s);
            const double ambienceLow = lower_.process(ml, sl);
            const double ambienceHigh = upper_.process(mh, sh);
            const double room = reflection(ambienceLow + .78 * ambienceHigh);

            const auto [front, cross, surround] = wet(i);
            double center = m + .39 * (front - m);
            // The surround kernel peaks around 2 kHz. Keep most of the
            // depth in the diffuse return instead of doubling the presence band.
            const double width = .065 + .065 * lower_.gain + .055 * upper_.gain;
            double side = s + .14 * cross + width * surround;
            side += .27 * lower_.gain * sl + .075 * upper_.gain * sh;
            eq.apply(center, side, m, s);
            side += .22 * room;
            // Anchor the image to the latency-aligned signal. Keep the main
            // width contribution independent of center activity.
            constexpr double mix = .35;
            center = m + mix * (center - m);
            side = s + mix * (side - s) + .04 * (sl + sh);
            eq.applyBody(center, side);
            contrast_.process(center, side);
            left = static_cast<float>(.74 * (center + side));
            right = static_cast<float>(.74 * (center - side));
            guard_.process(left, right);
        }
    }
};
} // namespace mining
