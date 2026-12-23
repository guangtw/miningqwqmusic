#pragma once

#include <algorithm>
#include <array>
#include <cmath>

namespace mining {
// Stereo-linked lookahead. Only the detector is oversampled.
class PeakGuard {
    static constexpr unsigned radius = 96, ramp = 89, ahead = 2 * ramp;
    static constexpr unsigned ring = 512;
    static_assert(ring > 2 * radius && ring > ahead + radius + 1);

    struct Frame { float left, right; };
    // Mirror the history to allow a contiguous read across the wrap.
    std::array<Frame, 2 * ring> history_{};
    using Phases = std::array<float, 16>;
    alignas(64) std::array<Phases, 2 * radius> taps_{};
    unsigned cursor_ = 0;
    bool start_ = true;

    static constexpr double ceiling = .858;
    // Initial bounds include the short filter. Its largest DC gain is
    // 8205/8192. Its prefix bound with linear interpolation is below 1.
    double dc_ = 1.002, slope_ = 1.;

    template<unsigned age> struct Maximum {
        struct Event { double value; unsigned step; };
        std::array<Event, ring> queue{};
        unsigned first = 0, last = 0, step = 0;
        static_assert(age + 1 < ring);
        double push(double value) {
            while (first != last && step - queue[first].step > age)
                first = (first + 1) % ring;
            while (first != last && queue[(last + ring - 1) % ring].value <= value)
                last = (last + ring - 1) % ring;
            queue[last] = {value, step++};
            last = (last + 1) % ring;
            return queue[first].value;
        }
    };
    Maximum<ahead + radius> peaks_;
    Maximum<2 * radius - 2> differences_;
    double reduction_ = 0;
    const double decay_ = std::exp(-1. / (48000 * .065));

    struct Average {
        std::array<double, ramp> samples{};
        unsigned pos = 0;
        double sum = 0;
        double push(double value) {
            sum += value - samples[pos];
            samples[pos] = value;
            pos = (pos + 1) % ramp;
            return sum / ramp;
        }
    } attack_, smooth_;

    static double level(Frame x) {
        return std::max(std::abs(x.left), std::abs(x.right));
    }

    // Independent short reconstruction, ITU-R BS.1770-5 Annex 2.
    // Its passband ripple can put some sharp edges above both sinc banks.
    // The coefficients in the recommendation are exact multiples of 1/8192.
    static double shortPeak(const Frame* x) {
        constexpr float kernel[12][4] = {
            {14, -239, -155, -68},     {90, 240, 271, 122},
            {-161, -424, -477, -218},  {272, 730, 832, 390},
            {-487, -1364, -1641, -838}, {1125, 3810, 6388, 7964},
            {7964, 6388, 3810, 1125},  {-838, -1641, -1364, -487},
            {390, 832, 730, 272},      {-218, -477, -424, -161},
            {122, 271, 240, 90},       {-68, -155, -239, 14}
        };
        std::array<Frame, 4> phases{};
        for (int i = 0; i < 12; ++i) {
            for (int j = 0; j < 4; ++j) {
                phases[j].left += kernel[i][j] * x[i].left;
                phases[j].right += kernel[i][j] * x[i].right;
            }
        }
        double peak = 0;
        for (auto frame : phases) peak = std::max(peak, level(frame));
        return peak / 8192;
    }

    double peak() {
        const auto* x = history_.data() + cursor_;
        const double sample = level(x[radius]);
        const double direct = std::max(sample, level(x[radius - 1]));
        const double delta = differences_.push(std::max(std::abs(x[0].left - x[1].left),
                                                        std::abs(x[0].right - x[1].right)));
        // A hot first sample can overshoot differently with endpoint
        // extension and zero padding. Cover its first fractional interval too.
        const bool first = start_ && sample > 1e-6;
        if (first) start_ = false;
        const double margin = first ? 1.15 : 1.;

        // Bound every phase before doing the dot products. Include a
        // rounding margin proportional to the largest possible tap input.
        const double upper = dc_ * direct + slope_ * delta;
        if (margin * (upper + .0002 * (direct + radius * delta)) < ceiling) return sample;
        // Arrange phases together so a single input sample can feed all
        // of them in parallel, without per-platform intrinsics.
        Phases l{}, r{};
        for (int i = 0; i < int(2 * radius); ++i) {
            for (int j = 0; j < 16; ++j) {
                l[j] += x[i].left * taps_[i][j];
                r[j] += x[i].right * taps_[i][j];
            }
        }
        float interpolated = 0;
        for (size_t j = 0; j < l.size(); ++j)
            interpolated = std::max({interpolated, std::abs(l[j]), std::abs(r[j])});
        return margin * std::max({double(interpolated), sample, shortPeak(x + radius - 6)});
    }

public:
    static constexpr int latency = radius + ahead;
    PeakGuard() {
        // Two 8x Blackman-windowed sinc banks. Check both full bandwidth
        // and a reconstruction rolling off just below Nyquist. A full-band
        // sample peak alone can miss overshoot after rate conversion.
        const double pi = std::acos(-1.);
        for (int j = 0; j < 16; ++j) {
            const double cutoff = j < 8 ? 1. : .956;
            double sum = 0;
            for (size_t i = 0; i < taps_.size(); ++i) {
                const double x = pi * (double(i) - radius + (j % 8) * .125);
                const double sinc = x == 0 ? cutoff : std::sin(x * cutoff) / x;
                const double w = sinc * (.42 + .5 * std::cos(x / radius) + .08 * std::cos(2 * x / radius));
                taps_[i][j] = float(w);
                sum += w;
            }
            double dc = 0;
            for (auto& tap : taps_) {
                tap[j] = float(tap[j] / sum);
                dc += tap[j];
            }
            // Subtract a linear interpolator of equal DC gain. The
            // remainder r sums to zero, so dot(r,x) = sum_i prefix(r,i)
            // * (x[i] - x[i+1]). Its magnitude is bounded by the largest
            // adjacent difference times the L1 norm of those prefixes.
            const double fraction = (j % 8) * .125;
            double prefix = 0, slope = 0;
            for (size_t i = 0; i + 1 < taps_.size(); ++i) {
                prefix += taps_[i][j];
                if (i == radius - 1) prefix -= dc * fraction;
                if (i == radius) prefix -= dc * (1 - fraction);
                slope += std::abs(prefix);
            }
            dc_ = std::max(dc_, std::abs(dc));
            slope_ = std::max(slope_, slope);
        }
    }

    void process(float& left, float& right) {
        history_[cursor_ + ring] = history_[cursor_] = {left, right};
        const double detected = peak();
        const double required = detected > ceiling ? 1 - ceiling / detected : 0;
        // A smaller second peak must remain protected through both
        // smoothing ramps, even while the preceding one releases.
        reduction_ = std::max(peaks_.push(required), reduction_ * decay_);
        const double gain = 1 - smooth_.push(attack_.push(reduction_));
        const auto delayed = history_[cursor_ + latency];
        left = static_cast<float>(delayed.left * gain);
        right = static_cast<float>(delayed.right * gain);
        cursor_ = (cursor_ + ring - 1) % ring;
    }
};
} // namespace mining
