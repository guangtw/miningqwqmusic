#pragma once

#include "Radix2.h"
#include "TransientBlend.h"
#include "VoiceMask.h"

namespace mining {
// Continuous, bounded-memory vocal contour. A 40 ms Hann window at a 10 ms
// hop is zero-padded to 2048 bins. Its four squared overlaps sum to 1.5.
class VocalBlend {
    using Complex = std::complex<double>;
    static constexpr int n = 2048, size = 1920, hop = 480;
    static_assert(211200 % hop == 0);
    std::array<Complex, size> input_{}, output_{};
    std::array<double, size> window_{};
    std::array<Complex, n> fftData_{};
    Radix2<n> fft_;
    VoiceMask estimator_;
    VoiceMask::Power mask_{}, centered_{};
    int pos_ = 0;
    double active_ = 0, fullness_ = 0, exposure_ = 0, harsh_ = 0;
    double level_ = 0, extra_ = 0;
    TransientBlend transient_;

    static double ramp(double t) {
        t = std::clamp(t, 0., 1.);
        return t * t * (3 - 2 * t);
    }
    static double gain(double db) { return std::exp(db * .11512925464970228); }

    void frame() {
        for (int i = 0; i < size; ++i)
            fftData_[i] = input_[(pos_ + i) % size] * window_[i];
        std::fill(fftData_.begin() + size, fftData_.end(), Complex{});
        fft_(fftData_);
        VoiceMask::Power m{}, s{};
        for (int k = 0; k < 960; ++k) {
            const auto a = fftData_[k], b = std::conj(fftData_[(n - k) % n]);
            m[VoiceMask::group(k)] += .25 * std::norm(a + b);
            s[VoiceMask::group(k)] += .25 * std::norm(a - b);
        }
        const auto estimate = estimator_.infer(m, s);
        double voice = 0, bed = 0, treble = 0, otherHigh = 0, body = 0, peak = 0;
        int peaks = 0;
        for (int k = 0; k < VoiceMask::groups; ++k) {
            const double power = m[k] + s[k];
            const double p = estimate[k];
            mask_[k] += .46 * (p - mask_[k]);
            const double center = ramp((m[k] / (power + .003) - .62) / .34);
            centered_[k] += .18 * (center - centered_[k]);
            if (k >= 6 && k < 192) {
                voice += m[k] * p;
                bed += power - m[k] * p;
                peak = std::max(peak, power);
                if (k < 110)
                    body += m[k];
            } else if (k >= 215) {
                treble += m[k] * p;
                otherHigh += power - m[k] * p;
            }
        }
        // Do not infer a lead from test tones, silence, or an isolated
        // partial. Smooth confidence independently from individual bins.
        for (int k = 6; k < 191; ++k)
            if (m[k] > .003 + peak * .002 && m[k] > m[k - 1] && m[k] > m[k + 1])
                ++peaks;
        // A rich, centered instrument can benefit from a small body
        // contour independently of whether the lead is classified as voice.
        const double rich = ramp((peaks - 3.) / 5);
        fullness_ += .096 * (rich * ramp(body / 42) - fullness_);
        const double confidence = rich * ramp(voice / (voice + bed + .1) * 5) * ramp(voice / 6);
        active_ += (confidence > active_ ? .19 : .066) * (confidence - active_);
        const double quiet = 1 - ramp((voice - 3200) / 11600);
        const double exposed = ramp((treble / (otherHigh + .08) - .55) / 1.72) * quiet;
        exposure_ += .095 * (exposed - exposure_);
        const double hiss = ramp((treble / (body + 4) - .055) / .35);
        harsh_ += (hiss > harsh_ ? .48 : .14) * (hiss - harsh_);
        const double contour = exposure_ * (1 - .54 * harsh_);
        const double lift = active_ * (gain(1.58) - 1);
        const double bodyLift = fullness_ * (gain(.45) - 1);

        // Apply a single positive, real gain to both channels in a bin.
        // Boosting just M would pull a panned instrument toward the center
        // whenever it coincides with the lead.
        double total = 0, added = 0;
        for (int k = 0; k <= n / 2; ++k) {
            const int j = std::min(VoiceMask::group(k), VoiceMask::groups - 1);
            const double p = .20 * mask_[std::max(j - 1, 0)] + .60 * mask_[j] +
                             .20 * mask_[std::min(j + 1, VoiceMask::groups - 1)];
            const double hz = k * (48000. / n);
            const double vowel = 1 - ramp((hz - 1500) / 2200);
            const double bell = ramp((hz - 900) / 2100) * (1 - ramp((hz - 5000) / 4200));
            const double air = ramp((hz - 5450) / 5000);
            const double sheen = ramp((hz - 4700) / 1800) * (1 - ramp((hz - 8500) / 4500));
            const double soften = contour * (.55 * bell + .49 * air - .33 * vowel + .17 * sheen);
            const double deEss = .53 * harsh_ * ramp((hz - 3600) / 3550);
            const double vocal = ramp((p - .075) / .92) * ramp((hz - 95) / 140)
                               * (1 - ramp((hz - 5400) / 4000));
            const double warmth = 1 - .08 * ramp((hz - 700) / 2350);
            const double correction = std::clamp(warmth - .6 * soften - deEss, 0., 1.18);
            const double tone = ramp((hz - 95) / 135) * (1 - ramp((hz - 440) / 1100));
            const double g = 1 + bodyLift * centered_[j] * tone + lift * vocal * correction;
            const int mirror = (n - k) % n;
            const double power = .5 * (std::norm(fftData_[k]) + std::norm(fftData_[mirror]));
            total += power;
            added += power * (g * g - 1);
            fftData_[k] *= g;
            if (mirror != k) fftData_[mirror] *= g;
        }
        level_ += .034 * (total - level_);
        extra_ += .034 * (added - extra_);
        const double trim = std::pow(1 + extra_ / (level_ + 1), -.43);
        fft_(fftData_, true);
        for (int i = 0; i < size; ++i)
            output_[(pos_ + i) % size] += fftData_[i] * (window_[i] * trim / (1.5 * n));
    }

public:
    static constexpr int latency = size;
    VocalBlend() {
        for (int i = 0; i < size; ++i)
            window_[i] = .5 - .5 * std::cos(2 * std::acos(-1.) * i / size);
    }
    void process(float *stereo, size_t frames) {
        for (size_t i = 0; i < frames; ++i) {
            const auto x = input_[pos_];
            const auto y = transient_.blend(
                x, input_[(pos_ + 240) % size], input_[(pos_ + 32) % size], output_[pos_]);
            const double l = stereo[2 * i], r = stereo[2 * i + 1];
            input_[pos_] = {(l + r) * .5, (l - r) * .5};
            output_[pos_] = {};
            stereo[2 * i] = float(y.real() + y.imag());
            stereo[2 * i + 1] = float(y.real() - y.imag());
            pos_ = (pos_ + 1) % size;
            if (pos_ % hop == 0)
                frame();
        }
    }
};
} // namespace mining
