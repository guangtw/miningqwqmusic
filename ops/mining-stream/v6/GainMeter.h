#pragma once
#include "Radix2.h"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <deque>

namespace local6 {
// Compare the same 100 ms of input and output, after lookahead compensation.
// Stereo is packed into one complex FFT. Summing mirrored bins cancels the
// cross terms, so hard-panned and out-of-phase signals both contribute.
class GainMeter {
    static constexpr int Samples = 4800, Size = 8192;
    using Power = std::array<double, 30>;
    using Audio = std::array<std::complex<double>, Samples>;
    mining::Radix2<Size> fft;
    std::array<std::complex<double>, Size> spectrum;
    std::array<double, Samples> hann;
    Audio source, result;
    int in = 0, out = 0, index = 0;
    std::deque<Power> pending;

    Power measure(const Audio& audio, int count) {
        double weight = 0;
        for (int i = 0; i < count; ++i) {
            double w = hann[i * Samples / count];
            spectrum[i] = audio[i] * w;
            weight += w * w;
        }
        std::fill(spectrum.begin() + count, spectrum.end(), std::complex<double>{});
        fft(spectrum);
        Power power{};
        // Third-octave bands around 1 kHz, limited to the audible range.
        int band = 0;
        double edge = 1000 * std::exp2(-15.5 / 3);
        for (int k = 4; k * 48000. / Size <= 20000; ++k) {
            while (band < 29 && k * 48000. / Size >= edge) { ++band; edge *= std::exp2(1. / 3); }
            power[band] += std::norm(spectrum[k]) + std::norm(spectrum[Size - k]);
        }
        // Parseval, Hann correction and the mean of the two channels.
        for (double& p : power) p /= 2 * Size * std::max(1., weight);
        return power;
    }

    void report() {
        if (pending.empty()) { out = 0; ++index; return; }
        const auto wet = measure(result, out);
        const auto dry = pending.front();
        pending.pop_front();
        // Deci-dBFS, dry then wet. Write once per window, off the PCM pipe.
        char line[512];
        int n = std::snprintf(line, sizeof line, "G %d", index++);
        for (const auto* bands : {&dry, &wet})
            for (double power : *bands) {
                long level = power < 1.e-10 ? -9999 : std::lround(100 * std::log10(power));
                n += std::snprintf(line + n, sizeof line - n, " %ld", level);
            }
        line[n++] = '\n';
        std::fwrite(line, 1, n, stderr);
        out = 0;
    }

  public:
    GainMeter() {
        for (int i = 0; i < Samples; ++i)
            hann[i] = .5 - .5 * std::cos(2 * std::acos(-1.) * i / Samples);
    }
    void dry(const float* data, int count) {
        for (int i = 0; i < count; ++i) {
            source[in++] = {data[2*i], data[2*i+1]};
            if (in == Samples) {
                pending.push_back(measure(source, in));
                in = 0;
            }
        }
    }
    void wet(float l, float r) {
        result[out++] = {l, r};
        if (out == Samples) report();
    }
    void finish() {
        if (in && in == out) {
            pending.push_back(measure(source, in));
            report();
        }
    }
};
} // namespace local6
