#pragma once
#include "Analysis.h"
#include "BinauralData.h"

namespace local6 {
// Uniform partitioned stereo convolution. Pack both ears as L+iR. Each
// 10 ms input block contributes to this block and the next seven, with
// a single saved overlap. No I/O lookahead or additional codec latency.
class Binaural {
    static constexpr int Size = 1024;
    static constexpr int Parts = std::size(measured::left) / (2 * Hop);
    static_assert(Size >= 2 * Hop && std::size(measured::left) == 2 * Hop * Parts);
    static_assert(std::size(measured::right) == std::size(measured::left));
    using C = std::complex<double>;
    using Partition = std::array<C, Size>;
    mining::Radix2<Size> fft;
    std::array<Partition, Parts> input{}, direct, mirror;
    Block overlap{};
    int cursor = 0;
    std::array<Complex, Bins> cross;

  public:
    explicit Binaural(const Transform& transform) {
        // Use relative phase and level of the far ear for the front
        // speakers, regularizing notches instead of inverting them.
        Spectrum nearEar{}, farEar{};
        for (size_t i = 0; i < std::size(measured::front) / 2; i++) {
            farEar[i] = measured::front[2 * i] / 32768.;
            nearEar[i] = measured::front[2 * i + 1] / 32768.;
        }
        transform(nearEar);
        transform(farEar);
        for (int j = 0; j < Bins; j++) {
            auto h = farEar[j] * std::conj(nearEar[j]) / (.08 + std::norm(nearEar[j]));
            cross[j] = static_cast<Complex>(h * std::min(1., .86 / (1.e-9 + std::abs(h))));
        }
        for (int p = 0; p < Parts; p++) {
            Partition left{}, right{};
            for (int i = 0; i < Hop; i++) {
                auto j = 2 * (p * Hop + i);
                left[i] = C(measured::left[j], measured::left[j + 1]);
                right[i] = C(measured::right[j], measured::right[j + 1]);
            }
            fft(left);
            fft(right);
            for (int k = 0; k < Size; k++) {
                // Split X = L+iR using the conjugate of X[-k], then
                // multiply each channel by its two measured ear paths.
                constexpr double scale = .5 / (65536. * Size);
                direct[p][k] = (left[k] - C(0, 1) * right[k]) * scale;
                mirror[p][k] = (left[k] + C(0, 1) * right[k]) * scale;
            }
        }
    }

    void front(int j, float mix, Complex& side) const {
        const Complex h = cross[j] * mix;
        // Reference the virtual speakers to their on-axis sum. Keep the
        // interaural phase difference but remove the common delay. No part
        // of a center vocal leaking through a mask gets a second arrival.
        const Complex sum = 1.f + h, difference = 1.f - h;
        const float power = std::norm(sum);
        side *= difference * std::conj(sum) /
                std::sqrt(power * (.24f * power + .76f * std::norm(difference)));
    }

    void add(const Block& send, Block& out) {
        Partition& current = input[cursor];
        for (int i = 0; i < Hop; i++)
            current[i] = C(send[2 * i], send[2 * i + 1]);
        std::fill(current.begin() + Hop, current.end(), C{});
        fft(current);
        Partition sum{};
        for (int p = 0; p < Parts; p++) {
            const auto& x = input[(cursor + Parts - p) % Parts];
            for (int k = 0; k < Size; k++)
                sum[k] += x[k] * direct[p][k] + std::conj(x[(Size - k) % Size]) * mirror[p][k];
        }
        fft(sum, true);
        for (int i = 0; i < Hop; i++) {
            out[2 * i] += overlap[2 * i] + static_cast<float>(sum[i].real());
            out[2 * i + 1] += overlap[2 * i + 1] + static_cast<float>(sum[i].imag());
            overlap[2 * i] = static_cast<float>(sum[i + Hop].real());
            overlap[2 * i + 1] = static_cast<float>(sum[i + Hop].imag());
        }
        cursor = (cursor + 1) % Parts;
    }
};
} // namespace local6
