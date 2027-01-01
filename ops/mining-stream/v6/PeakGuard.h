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

    static constexpr double baseCeiling = .858, mixCeiling = .875;
    // Restore the 1.10 dB difference between the two output trims. The
    // neural mix still measures reserve at its trained reference level.
    static constexpr double makeup = 1.135010815672315;
    static constexpr double split = mixCeiling / (baseCeiling * makeup);
    const bool temporal_;
    const double ceiling;
    // Initial bounds include the short filter. Its largest DC gain is
    // 8205/8192. Its prefix bound with linear interpolation is below 1.
    double dc_ = 1.002, slope_ = 1.;

    template<unsigned age, unsigned size = ring> struct Maximum {
        struct Event { double value; unsigned step; };
        std::array<Event, size> queue{};
        unsigned first = 0, last = 0, step = 0;
        static_assert(age + 1 < size);
        double push(double value) {
            while (first != last && step - queue[first].step > age)
                first = (first + 1) % size;
            while (first != last && queue[(last + size - 1) % size].value <= value)
                last = (last + size - 1) % size;
            queue[last] = {value, step++};
            last = (last + 1) % size;
            return queue[first].value;
        }
    };
    Maximum<ahead + radius> peaks_;
    Maximum<2 * radius - 2> differences_;
    double reduction_ = 0;
    const double decay_ = std::exp(-1. / (48000 * .065));

    template<unsigned width> struct Average {
        std::array<double, width> samples{};
        unsigned pos = 0;
        double sum = 0;
        double push(double value) {
            sum += value - samples[pos];
            samples[pos] = value;
            pos = (pos + 1) % width;
            return sum / width;
        }
    };
    template<unsigned width> struct Triangle {
        Average<width> first, second;
        double push(double x) { return second.push(first.push(x)); }
    };
    template<class T, unsigned length> struct Delay {
        std::array<T, length> samples{};
        unsigned pos = 0;
        T push(T x) {
            T old = samples[pos];
            samples[pos] = x;
            pos = (pos + 1) % length;
            return old;
        }
    };
    Triangle<ramp> smooth_;

    // If a kick uses up the extra headroom, take the excess from its
    // low-frequency component first. The symmetric filter and the dry
    // path have identical group delay. Both channels use one envelope.
    struct BassReserve {
        static constexpr unsigned width = 80, rise = 128, lead = 2 * (rise - 1);
        static constexpr unsigned latency = width - 1 + lead;
        Triangle<width> left, right;
        Delay<Frame, width - 1> align;
        Delay<Frame, lead> signal, bass;
        Delay<bool, latency> live;
        Maximum<lead + 768, 1024> hold;
        Triangle<rise> smooth;
        double amount = 0;
        const double release = std::exp(-1. / (48000 * .022));

        static double demand(double sample, double low) {
            if (std::abs(sample) <= mixCeiling) return 0;
            // Engage gradually as in-phase bass accounts for 50-75% of
            // the crest. Leave isolated treble and opposite polarity alone.
            double share = std::clamp(4 * (low / sample - .5), 0., 1.);
            return share * std::min(.16, 1.2 * (1 - mixCeiling / std::abs(sample)));
        }
        Frame process(Frame input, bool valid) {
            Frame low{float(left.push(input.left)), float(right.push(input.right))};
            Frame x = align.push(input);
            double need = std::max(demand(x.left, low.left), demand(x.right, low.right));
            // Cover the two smoothing ramps and hold for another 16 ms
            // so the gain does not follow individual bass half-cycles.
            amount = std::max(hold.push(need), amount * release);
            double g = smooth.push(amount);
            x = signal.push(x);
            low = bass.push(low);
            // The symmetric filter extends beyond the actual PCM at both
            // ends. Give the detector the same zero padding as the file.
            if (!live.push(valid)) return {};
            return {float(x.left - g * low.left), float(x.right - g * low.right)};
        }
    } reserve_;

    // A shallow crest must not duck the whole phrase for 65 ms. Limit
    // only the added level on a shorter envelope, aligned to the same
    // delayed sample as the original guard. Both use the true-peak detector.
    struct Crest {
        static constexpr unsigned width = 32, lead = 2 * (width - 1);
        Maximum<lead + 32> hold;
        Triangle<width> smooth;
        Delay<double, ahead - lead> align;
        double amount = 0;
        const double release = std::exp(-1. / (48000 * .001));
        double push(double required) {
            amount = std::max(hold.push(std::min(required, 1 - split)), amount * release);
            return align.push(smooth.push(amount));
        }
    } crest_;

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
    int latency() const { return radius + ahead + (temporal_ ? BassReserve::latency : 0); }
    explicit PeakGuard(bool temporal = false)
        : temporal_(temporal), ceiling(temporal ? mixCeiling : baseCeiling) {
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

    void process(float& left, float& right, bool valid) {
        Frame input{left, right};
        if (temporal_) input = reserve_.process({float(left * makeup), float(right * makeup)}, valid);
        history_[cursor_ + ring] = history_[cursor_] = input;
        const double detected = peak();
        const double required = detected > ceiling ? 1 - ceiling / detected : 0;
        // A smaller second peak must remain protected through both
        // smoothing ramps, even while the preceding one releases.
        // Above the split, the two gain factors multiply back to the
        // required gain. Deeper overloads keep their original release.
        const double deep = temporal_ ? std::max(0., 1 - (1 - required) / split) : required;
        reduction_ = std::max(peaks_.push(deep), reduction_ * decay_);
        double gain = 1 - smooth_.push(reduction_);
        if (temporal_) gain *= 1 - crest_.push(required);
        const auto delayed = history_[cursor_ + radius + ahead];
        left = static_cast<float>(delayed.left * gain);
        right = static_cast<float>(delayed.right * gain);
        cursor_ = (cursor_ + ring - 1) % ring;
    }
};
} // namespace mining
