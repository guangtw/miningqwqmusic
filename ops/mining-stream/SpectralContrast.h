#pragma once

#include "Radix2.h"
#include <algorithm>

namespace mining {
// Four overlapping Hann windows, one packed M+iS transform. Control both
// channels together on attacks. Only existing, diffuse side energy can
// receive a separate lift on decays.
class SpectralContrast {
    using Complex = std::complex<double>;
    static constexpr size_t n = 1024, hop = n / 4;
    static_assert(211200 % hop == 0); // same phase on a warmed seek
    struct Range {
        size_t end;                  // exclusive FFT bin, 46.875 Hz per bin
        double attackDb, tailDb;
    };
    static constexpr Range ranges[] = {
        {3, 5.2, 0}, {6, 3.4, .6}, {11, 2.4, 2.5}, {19, 2.6, 3.8},
        {32, 3.0, 3.6}, {51, 3.4, 3.2}, {81, 2.9, 3.1}, {121, 2.5, 2.7},
        {194, 1.25, 1.3}, {301, 2.9, 2.8}, {513, 2.2, .8}
    };
    static constexpr size_t count = sizeof(ranges) / sizeof(Range);
    struct Gains { double mid = 1, side = 1; };
    struct History {
        double recent = 0, body = 0, mid = 0, side = 0;
        Complex cross{};
        double attack = 0, tail = 0, energy = 0, extra = 0;
    };
    std::array<History, count> history_{};
    std::array<Complex, n> input_{}, output_{}, spectrum_{};
    std::array<double, n> window_{};
    size_t pos_ = 0;
    double recentEnergy_ = 0, futureEnergy_ = 0;
    Radix2<n> fft_;

    static double ramp(double x) {
        x = std::clamp(x, 0., 1.);
        return x * x * (3 - 2 * x);
    }

    Gains measure(size_t band, size_t begin) {
        auto& h = history_[band];
        const auto range = ranges[band];
        double m = 0, s = 0;
        Complex cross{};
        for (size_t k = begin; k < range.end; ++k) {
            const auto a = spectrum_[k], b = std::conj(spectrum_[(n - k) % n]);
            const auto mid = (a + b) * .5, side = (a - b) * Complex(0, -.5);
            m += std::norm(mid);
            s += std::norm(side);
            cross += mid * std::conj(side);
        }

        // Compare a fresh event with both its immediate predecessor and the
        // sustained bed. Reject silence and slow swells; a held note settles
        // back at unity without compressing the body of the note.
        const double power = m + s;
        constexpr double floor = .003;
        const double rise = ramp((power / (h.recent + floor) - 1.08) / 1.85);
        const double crest = ramp((power / (h.body + floor) - 1.12) / 2.3);
        const double hit = std::sqrt(rise * crest);
        h.attack = std::max(hit, h.attack * (band < 2 ? .84 : .69));
        h.recent += .235 * (power - h.recent);
        h.body += .034 * (power - h.body);

        // A fixed pan or a delayed copy is coherent even when L/R have
        // different phases. Keep those images stable, including hard pans.
        h.mid += .095 * (m - h.mid);
        h.side += .095 * (s - h.side);
        h.cross += .095 * (cross - h.cross);
        const double coherence = std::norm(h.cross) / (h.mid * h.side + 1e-12);
        const double share = h.side / (h.mid + h.side + floor);
        const double spread = ramp((share - .012) / .07) * ramp((.55 - share) / .29);
        const double decay = ramp((1.1 - power / (h.recent + floor)) / .88);
        const double ambient = spread * ramp((.87 - coherence) / .68) * (.36 + .64 * decay);
        h.tail += (ambient > h.tail ? .20 : .34) * (ambient - h.tail);
        const double direct = range.attackDb * h.attack;
        const double space = range.tailDb * h.tail * (1 - h.attack);
        // Repeated hits should not turn into a permanent EQ boost. Measure
        // the extra spectral energy, then give part back over the phrase.
        const double gm = std::pow(10., direct / 20);
        const double gs = std::pow(10., (direct + space) / 20);
        h.energy += .009 * (power - h.energy);
        h.extra += .009 * (m * (gm * gm - 1) + s * (gs * gs - 1) - h.extra);
        const double trim = 1 / std::sqrt(1 + std::min(.46, .67 * h.extra / (h.energy + floor)));
        return {gm * trim, gs * trim};
    }

    void frame() {
        for (size_t i = 0; i < n; ++i) spectrum_[i] = input_[(pos_ + i) % n] * window_[i];
        fft_(spectrum_);
        std::array<Gains, count> gains;
        for (size_t b = 0; b < count; ++b)
            gains[b] = measure(b, b == 0 ? 0 : ranges[b - 1].end);

        // Blend adjacent controls in frequency to avoid abrupt bin edges.
        size_t b = 0;
        for (size_t k = 0; k <= n / 2; ++k) {
            const auto center = [](size_t j) {
                const size_t first = j ? ranges[j - 1].end : 0;
                return (first + ranges[j].end - 1) * .5;
            };
            while (b + 2 < count && k > center(b + 1)) ++b;
            const double t = ramp((k - center(b)) / (center(b + 1) - center(b)));
            const double gm = gains[b].mid + t * (gains[b + 1].mid - gains[b].mid);
            const double gs = gains[b].side + t * (gains[b + 1].side - gains[b].side);
            const size_t mirror = (n - k) % n;
            const auto a = spectrum_[k], z = std::conj(spectrum_[mirror]);
            const auto m = (a + z) * (.5 * gm), is = (a - z) * (.5 * gs);
            spectrum_[k] = m + is;
            spectrum_[mirror] = std::conj(m - is);
        }
        fft_(spectrum_, true);
        // The four squared Hann windows sum to 1.5, including across blocks.
        for (size_t i = 0; i < n; ++i)
            output_[(pos_ + i) % n] += spectrum_[i] * (window_[i] / (1.5 * n));
    }

public:
    static constexpr int latency = n;
    SpectralContrast() {
        for (size_t i = 0; i < n; ++i) window_[i] = .5 - .5 * std::cos(2 * std::acos(-1.) * i / n);
    }
    void process(double& mid, double& side) {
        // Keep windowed gain changes from leaking into silence before a
        // sharp attack. Compare the last 2 ms with a 5 ms lookahead.
        const auto dry = input_[pos_];
        recentEnergy_ += .011 * (std::norm(dry) - recentEnergy_);
        futureEnergy_ += .011 * (std::norm(input_[(pos_ + hop) % n]) - futureEnergy_);
        const double amount = ramp(8 * recentEnergy_ / (futureEnergy_ + 1e-10));
        const auto mixed = dry + amount * (output_[pos_] - dry);
        input_[pos_] = {mid, side};
        mid = mixed.real();
        side = mixed.imag();
        output_[pos_] = {};
        pos_ = (pos_ + 1) % n;
        if (pos_ % hop == 0) frame();
    }
};
} // namespace mining
