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
        {3, 4.1, 0}, {6, 2.9, .6}, {11, 2.4, 2.5}, {19, 2.6, 3.8},
        {32, 3.0, 2.8}, {51, 3.4, 2.2}, {81, 2.9, 2.3}, {121, 2.5, 1.9},
        {194, 1.25, 1.1}, {301, 2.9, 2.8}, {513, 2.2, .8}
    };
    static constexpr size_t count = sizeof(ranges) / sizeof(Range);
    struct Gains { double mid = 1, side = 1, focusSide = 1; };
    struct History {
        double recent = 0, body = 0, mid = 0, side = 0;
        Complex cross{};
        double attack = 0, tail = 0, energy = 0, extra = 0, center = 0;
    };
    std::array<History, count> history_{};
    std::array<double, n / 2 + 1> sideAmount_{};
    std::array<Complex, n> input_{}, output_{}, spectrum_{};
    std::array<double, n> window_{};
    size_t pos_ = 0;
    double recentEnergy_ = 0, futureEnergy_ = 0;
    double lead_ = 0, edge_ = 0;
    Radix2<n> fft_;

    static double ramp(double x) {
        x = std::clamp(x, 0., 1.);
        return x * x * (3 - 2 * x);
    }

    Gains measure(size_t band, size_t begin) {
        auto& h = history_[band];
        const auto range = ranges[band];
        double m = 0, s = 0, center = 0;
        Complex cross{};
        for (size_t k = begin; k < range.end; ++k) {
            const auto a = spectrum_[k], b = std::conj(spectrum_[(n - k) % n]);
            const auto mid = (a + b) * .5, side = (a - b) * Complex(0, -.5);
            const double pm = std::norm(mid), ps = std::norm(side);
            m += pm;
            s += ps;
            center += std::max(0., pm - 3 * ps);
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
        h.center += .095 * (center - h.center);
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
        const double gs = std::pow(10., (direct + .3 * space) / 20);
        h.energy += .009 * (power - h.energy);
        h.extra += .009 * (m * (gm * gm - 1) + s * (gs * gs - 1) - h.extra);
        const double trim = 1 / std::sqrt(1 + std::min(.46, .67 * h.extra / (h.energy + floor)));
        return {gm * trim, gs * trim};
    }

    void focus(std::array<Gains, count>& gains) {
        // Look for a centered lead spanning both body and articulation.
        // Estimate it from individual bins: a wide bed in the same band
        // can otherwise hide the lead from a broadband M/S detector.
        const auto& h = history_;
        const auto evidence = [&](size_t from, size_t to) {
            double center = 0, total = 0;
            for (size_t b = from; b < to; ++b) {
                center += h[b].center;
                total += h[b].mid + h[b].side;
            }
            return ramp((center / (total + .5) - .12) / .55);
        };
        // Leave a gap between the detectors. One held tone straddling
        // the boundary must not look like two independent partials.
        const double target = std::sqrt(evidence(2, 4) * evidence(5, 7));
        lead_ += (target > lead_ ? .14 : .032) * (target - lead_);

        // Sibilants and exposed cymbals need a much faster veto than
        // vowels. Keep it local to the extra lift, never gate the dry mix.
        const double upper = h[8].recent + h[9].recent;
        const double body = h[4].body + h[5].body + h[6].body;
        const double sharp = ramp((upper / (body + 1.) - .19) / .60);
        edge_ += (sharp > edge_ ? .65 : .07) * (sharp - edge_);
        const double soft = 1 - ramp((body - 55) / 520);
        const double detail = lead_ * (1 + .42 * soft);
        const double air = 1 - edge_;
        // Broad, smoothly interpolated curves. Let the sides breathe
        // between phrases. Bass and the original attack analysis are independent.
        const double midDb[count] = {0, 0, 1.26*lead_, 1.36*lead_, .45*lead_,
            .38*detail, 1.56*detail, (.95 + 2.03*detail)*air, (1.2 + 1.65*detail)*air,
            (1.85 + 2.15*detail)*air, (1.25 + 1.55*detail)*air};
        const double sideDb[count] = {0, 0, -1.8*lead_, -2.86*lead_, -3.9*lead_,
            -4.2*lead_, -1.9*lead_, -1.6*lead_, -.8*lead_, 1.65*air, 1.25*air};
        for (size_t b = 2; b < count; ++b) {
            const auto& v = h[b];
            // Keep coherent pans and side-only signals out of the ducking path.
            const double coherence = std::norm(v.cross) / (v.mid * v.side + 1e-12);
            const double diffuse = ramp((.93 - coherence) / .55)
                                 * ramp((v.mid / (v.mid + v.side + .003) - .2) / .35);
            gains[b].mid *= std::pow(10., .3 * midDb[b] / 20);
            gains[b].focusSide = std::pow(10., .75 * sideDb[b] * diffuse / 20);
        }
    }

    void frame() {
        for (size_t i = 0; i < n; ++i) spectrum_[i] = input_[(pos_ + i) % n] * window_[i];
        fft_(spectrum_);
        std::array<Gains, count> gains;
        for (size_t b = 0; b < count; ++b)
            gains[b] = measure(b, b == 0 ? 0 : ranges[b - 1].end);
        focus(gains);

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
            // A wide band can contain both an anchored instrument and a
            // diffuse bed. Duck only bins where side power dominates.
            const double pm = std::norm(a + z), ps = std::norm(a - z);
            // Smooth at the 256-sample hop (~21 ms time constant).
            const double target = ramp((ps / (pm + ps + .012) - .5) / .4);
            auto& amount = sideAmount_[k];
            amount += .22 * (target - amount);
            const double focus = gains[b].focusSide + t * (gains[b + 1].focusSide - gains[b].focusSide);
            const auto m = (a + z) * (.5 * gm);
            // Leave bass and the top octave out of the extra width path.
            const double hz = k * (48000. / n);
            const double width = 1 + .21 * ramp((hz - 150) / 225) * (1 - ramp((hz - 5200) / 3500));
            const auto is = (a - z) * (.5 * gs * (1 + amount * (width * focus - 1)));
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
