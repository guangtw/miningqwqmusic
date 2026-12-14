#pragma once
#include <array>
#include <complex>
#include <cstddef>

namespace mining {
// Forward and inverse transforms are both unscaled.
template<size_t n> class Radix2 {
    static_assert(n >= 2 && (n & (n - 1)) == 0);
    using Complex = std::complex<double>;
    using Spectrum = std::array<Complex, n>;
    std::array<Complex, n / 2> roots_{};
    std::array<size_t, n> reverse_{};

public:
    Radix2() {
        for (size_t i = 0; i < roots_.size(); ++i) roots_[i] = std::polar(1., -2 * std::acos(-1.) * i / n);
        for (size_t i = 1; i < n; ++i) reverse_[i] = reverse_[i >> 1] / 2 + (i & 1) * (n / 2);
    }
    void operator()(Spectrum& data, bool inverse = false) const {
        for (size_t i = 0; i < n; ++i) if (i < reverse_[i]) std::swap(data[i], data[reverse_[i]]);
        for (size_t step = 2; step <= n; step *= 2) {
            const auto half = step / 2;
            for (size_t base = 0; base < n; base += step) {
                for (size_t j = 0; j < half; ++j) {
                    const auto root = roots_[j * (n / step)];
                    const auto a = data[base+j], b = data[base+j+half] * (inverse ? std::conj(root) : root);
                    data[base+j] = a+b;
                    data[base+j+half] = a-b;
                }
            }
        }
    }
};
} // namespace mining
