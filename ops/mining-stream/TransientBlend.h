#pragma once

#include <algorithm>
#include <complex>

namespace mining {
// Crossfade only the spectral correction. The dry signal never goes
// through a gate. Energy envelopes decay in about 1.9 ms at 48 kHz.
class TransientBlend {
    using Complex = std::complex<double>;
    struct Envelope {
        double left = 0, right = 0;
        void push(Complex x, double rate = .011) {
            const double a = x.real() + x.imag(), b = x.real() - x.imag();
            left += rate * (a * a - left);
            right += rate * (b * b - right);
        }
        double total() const { return left + right; }
    } recent_, future_, soon_;

    static double ramp(double t) {
        t = std::clamp(t, 0., 1.);
        return t * t * (3 - 2 * t);
    }

public:
    // Both spectral stages already buffer the dry samples. Use their next
    // 32 samples and the sample about 5 ms ahead without adding latency.
    Complex blend(Complex x, Complex ahead, Complex soon, Complex wet) {
        recent_.push(x);
        future_.push(ahead);
        soon_.push(soon, .035);
        const double linked = ramp(8 * recent_.total() / (future_.total() + 4e-10));

        // A sustained sound on one side can otherwise hide a jump from
        // silence on the other. Only reduce the correction on that side.
        const double floor = .00012 * recent_.total() + 1e-10;
        auto amount = [=](double recent, double future, double imminent, double error) {
            const double power = std::max(future, imminent) + 3 * error * error + floor;
            return std::min(linked, ramp(16 * recent / power));
        };
        const Complex delta = wet - x; // M + i S
        const double errL = delta.real() + delta.imag();
        const double errR = delta.real() - delta.imag();
        const double l = amount(recent_.left, future_.left, soon_.left, errL);
        const double r = amount(recent_.right, future_.right, soon_.right, errR);
        if (l == r) return x + l * delta;
        return x + Complex(.5 * (l * errL + r * errR), .5 * (l * errL - r * errR));
    }
};
} // namespace mining
