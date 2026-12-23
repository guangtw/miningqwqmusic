#pragma once

#include "Radix2.h"
#include "TransientBlend.h"
#include <algorithm>

namespace mining {
// Four overlapping Hann windows, one packed M+iS transform. Control both
// channels together on attacks. Most of the spatial gain is shared as
// well. A separate lift is reserved for existing, diffuse side energy.
class SpectralContrast {
    using Complex = std::complex<double>;
    static constexpr size_t n = 1024, hop = n / 4;
    static_assert(211200 % hop == 0); // same phase on a warmed seek
    struct Range {
        size_t end;                  // exclusive FFT bin, 46.875 Hz per bin
        double attackDb;
    };
    static constexpr Range ranges[] = {
        {3, 4.1}, {6, 2.9}, {11, 2.4}, {19, 2.6}, {32, 3.0}, {51, 3.4},
        {81, 2.9}, {121, 2.5}, {194, 1.25}, {301, 2.9}, {513, 2.2}
    };
    static constexpr size_t count = sizeof(ranges) / sizeof(Range);
    struct Gains { double common = 1, focus = 1, diffuse = 0; };
    struct History {
        double recent = 0, body = 0, mid = 0, side = 0;
        Complex cross{};
        double attack = 0, energy = 0, extra = 0, center = 0;
        double coherence() const {
            return std::norm(cross) / (mid * side + 1e-12);
        }
    };
    struct Bin {
        double shared = 0, lift = 0, amount = 0;
        double mid = 0, side = 0, prevPower = 0;
        Complex cross{}, prev{}, predict{};
    };
    std::array<History, count> history_{};
    std::array<Bin, n / 2 + 1> spatial_{};
    std::array<Complex, n> input_{}, output_{}, spectrum_{};
    std::array<double, n> window_{};
    size_t pos_ = 0;
    TransientBlend transient_;
    double lead_ = 0, edge_ = 0, available_ = 0, narrow_ = 0;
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
        const double share = h.side / (h.mid + h.side + floor);
        const double accent = std::pow(10., .9 * range.attackDb * h.attack / 20);
        // Repeated hits should not turn into a permanent EQ boost.
        h.energy += .009 * (power - h.energy);
        h.extra += .009 * (power * (accent * accent - 1) - h.extra);
        const double diffuse = ramp((.89 - h.coherence()) / .58) * ramp((.52 - share) / .22);
        return {accent, 1, diffuse * (1 - .68 * h.attack)};
    }

    void focus(std::array<Gains, count>& gains) {
        const auto& h = history_;
        // Estimate how much side power cannot be predicted from the mid
        // in each band. Leave fixed pans and already wide mixes alone.
        double mid = 0, side = 0, predictable = 0;
        for (size_t b = 1; b < 9; ++b) {
            mid += h[b].mid;
            side += h[b].side;
            predictable += std::norm(h[b].cross) / (h[b].mid + 1e-6);
        }
        const double share = side / (mid + side + .003);
        const double diffuse = ramp((.965 - predictable / (side + .003)) / .57);
        available_ += .035 * (ramp((.42 - share) / .29) * diffuse - available_);
        narrow_ += .015 * (ramp((.22 - share) / .175) - narrow_);
        // Look for centered energy in both body and articulation.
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
        // Use a gentle common contour. Only side-dominant bins may
        // yield space when a centered lead overlaps a diffuse bed.
        const double color[count] = {0, 0, .11*lead_, .12*lead_, .04*lead_,
            .03*detail, .13*detail, (.08 + .17*detail)*air, (.10 + .14*detail)*air,
            (.16 + .18*detail)*air, (.11 + .13*detail)*air};
        constexpr double presence[count] = {0, 0, 0, 0, 0, .6, 1, 1, .86, .38, .13};
        constexpr double attenuation[count] = {0, 0, 1.8, 2.8, 3.8, 4.1, 1.9, 1.6, .8, 0, 0};
        for (size_t b = 2; b < count; ++b) {
            const auto& v = h[b];
            const double bed = ramp((.93 - v.coherence()) / .55)
                             * ramp((v.mid / (v.mid + v.side + .003) - .2) / .35);
            const double lift = .33 * presence[b] * (1 - .56 * edge_);
            gains[b].common *= std::pow(10., (lift + color[b] * 1.32) / 20);
            gains[b].focus = std::pow(10., -1.06 * attenuation[b] * lead_ * bed / 20);
        }
    }

    // The second component from the packed FFT is i*S. The phase
    // rotation cancels in the magnitudes of both correlations below.
    void spatialGain(size_t k, Gains g, Complex& mid, Complex& iSide) {
        auto& h = spatial_[k];
        const double pm = 4 * std::norm(mid), ps = 4 * std::norm(iSide);
        const double fresh = ps / (pm + ps + .012);
        // Follow momentary lateral dominance in ~19 ms and the underlying
        // distribution in ~79 ms. Keep the full bass and top end linked.
        h.amount += .25 * (ramp((fresh - .38) / .53) - h.amount);
        h.mid += .065 * (pm - h.mid);
        h.side += .065 * (ps - h.side);
        const double ratio = h.side / (h.mid + h.side + .012);
        const double contrast = ratio + .47 * (fresh - ratio);
        const double lateral = ramp((contrast - .002) / (.16 * (1 - .5 * narrow_)));

        // Protect a stable panned/delayed source even if a different
        // frequency in the same band is diffuse. A sustained side tone
        // masked by a centered source is still predictable one hop later.
        h.cross += .065 * (4. * mid * std::conj(iSide) - h.cross);
        // Avoid a fixed additive floor here. It would misclassify a quiet
        // but perfectly coherent hard pan as diffuse and leak to the other ear.
        const double joint = h.side * h.mid;
        const double coherence = joint > 1e-18 ? std::norm(h.cross) / joint : 1.;
        const double diffuse = 1 - ramp((coherence - .42) / .5);
        const double pan = 8 * std::abs((std::conj(mid) * iSide).imag()) / (pm + ps + .012);
        const double instant = 1 - .25 * ramp((pan - .32) / .51);
        h.predict += .065 * (4. * iSide * std::conj(h.prev) - h.predict);
        h.prevPower += .065 * (4 * std::norm(h.prev) - h.prevPower);
        h.prev = iSide;
        const double scale = h.prevPower * h.side;
        const double periodicity = scale > 1e-18 ? std::norm(h.predict) / scale : 1.;
        const double changing = 1 - ramp((periodicity - .62) / .35);

        const double hz = k * (48000. / n);
        const double band = ramp((hz - 155) / 220) * (1 - ramp((hz - 5200) / 3500));
        const double space = available_ * band;
        const double bed = space * (1 - h.amount);
        const double width = 1 + .41 * space;
        const double focus = 1 + available_ * (g.focus - 1);
        // Favor bins where a backing part is already audible. Share the
        // main correction so even a wide guitar keeps its pan position.
        const double weight = .38 * lateral + .62 * ramp((contrast - .006) / .42);
        const double lift = (.16 + .16 * narrow_) * bed * (.36 + .64 * g.diffuse) * weight;
        const double targetGain = lift + h.amount * (width * focus - 1);
        h.shared += .57 * (targetGain - h.shared);
        const double common = 1 + h.shared;
        // Limit the much smaller side-only term at low frequencies where
        // interchannel timing is particularly informative.
        const double protect = .58 + .42 * ramp((hz - 620) / 1400);
        const double boost = bed * g.diffuse * diffuse * instant * changing * (.012 + .06 * narrow_) * protect;
        h.lift += .31 * (boost - h.lift);
        const double extra = .35 * boost + .65 * h.lift;
        mid *= g.common * common;
        iSide *= g.common * (common + extra);
    }

    void frame() {
        for (size_t i = 0; i < n; ++i) spectrum_[i] = input_[(pos_ + i) % n] * window_[i];
        fft_(spectrum_);
        std::array<Gains, count> gains;
        for (size_t b = 0; b < count; ++b)
            gains[b] = measure(b, b == 0 ? 0 : ranges[b - 1].end);
        // Never transfer a long-term gain reduction from a nearly
        // empty neighbor into a sustained note at a band boundary.
        for (size_t i = 0; i < count; ++i) {
            const auto& h = history_[i];
            const double neighbor = (i ? history_[i - 1].energy : 0)
                                  + (i + 1 < count ? history_[i + 1].energy : 0);
            const double load = h.extra / (h.energy + .003 + .014 * neighbor);
            gains[i].common /= std::sqrt(1 + std::min(.46, .67 * load));
        }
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
            const auto blend = [t](double a, double b) { return a + t * (b - a); };
            const auto& l = gains[b];
            const auto& r = gains[b + 1];
            const Gains g{blend(l.common, r.common), blend(l.focus, r.focus), blend(l.diffuse, r.diffuse)};
            const size_t mirror = (n - k) % n;
            const auto a = spectrum_[k], z = std::conj(spectrum_[mirror]);
            auto m = (a + z) * .5, is = (a - z) * .5;
            spatialGain(k, g, m, is);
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
        const auto mixed = transient_.blend(
            dry, input_[(pos_ + hop) % n], input_[(pos_ + 32) % n], output_[pos_]);
        input_[pos_] = {mid, side};
        mid = mixed.real();
        side = mixed.imag();
        output_[pos_] = {};
        pos_ = (pos_ + 1) % n;
        if (pos_ % hop == 0) frame();
    }
};
} // namespace mining
