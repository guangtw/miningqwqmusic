#pragma once
#include "Projection.h"
#include "Binaural.h"
#include "Presence.h"

namespace local6 {
struct ToneFrame {
    Curve input, output, weights, correction, smoothed;
    float dry, wet, common;
};
class Timbre {
    const Profile& c;
    History<ToneFrame> f;
    Binaural room;
    Presence presence;
    Spectrum drySpectrum, roomSpectrum, centerSpectrum;
    std::array<Block, 4> direct{}, diffuse{}, center{};
    const Transform& fft;
    static void pack(Spectrum& data, int j, Complex l, Complex r) {
        data[j] = {l.real() - r.imag(), l.imag() + r.real()};
        if (j > 0 && j < N / 2)
            data[N - j] = {l.real() + r.imag(), r.real() - l.imag()};
    }

  public:
    Timbre(const Profile& p, int length, const Transform& transform)
        : c(p), f(2 * (p.window + p.taper) + 6, length), room(transform), fft(transform) {}

    void measure(int t, const Spectra& z, bool wet) {
        ToneFrame& x = f[t];
        if (!wet)
            x = ToneFrame{};
        auto& energy = wet ? x.output : x.input;
        float& level = wet ? x.wet : x.dry;
        const float voice = std::clamp(c.coefficients[6], 0.f, 2.6f) / 1.80f;
        for (int j = 0; j < Bins; j++) {
            float power = std::norm(z.m[j]) + std::norm(z.s[j]);
            if (wet && c.leadFraction > 0.f) {
                const float dB = std::clamp(c.pool[j].get(z.lead) * voice, -1.45f, 1.64f);
                power *= dbAmp(2.f * c.leadFraction * dB);
            }
            float ear = power * c.ear[j];
            level += ear;
            for (int k = 0; k < 9; k++)
                energy[k] += power * c.analyze[j][k];
            if (wet)
                for (int k = 0; k < 9; k++)
                    x.weights[k] += ear * c.correct[j][k];
        }
    }
    void update(int t) {
        const int r = c.window;
        auto a = f.average(t, r, &ToneFrame::input), b = f.average(t, r, &ToneFrame::output);
        auto& x = f[t];
        x.smoothed = f.average(t, r, &ToneFrame::weights);
        float dry = f.mean(t, r, &ToneFrame::dry);
        x.common = f.mean(t, r, &ToneFrame::wet);
        float relative = (x.common + 1.e-8f) / (dry + 1.e-8f);
        float floor = dry * c.floor + 1.e-7f;
        for (int k = 0; k < 9; k++) {
            float change = 4.342944819f * std::log((b[k] / relative + floor) / (a[k] + floor));
            float delta = (c.target[k] - change) * (a[k] / (a[k] + floor)) * c.strength[k];
            x.correction[k] = c.limit * std::tanh(delta / c.limit);
        }
    }

    // Exactly four windows overlap every output sample, including the first
    // and last. Correct the total spectrum and reconstruct L+iR in one IFFT.
    const Block& synthesize(int t, const Spectra& z) {
        Curve delta = f.average(t, c.taper, &ToneFrame::correction);
        float offset = dot(delta, f[t].smoothed) / (f[t].common + 1.e-6f);
        float voice = std::clamp(c.coefficients[6], 0.f, 2.6f) / 1.80f;
        for (int j = 0; j < Bins; j++) {
            float tone = dot(delta, c.correct[j]) - offset;
            float contrast = std::clamp(c.pool[j].get(z.lead) * voice, -1.45f, 1.64f);
            // Apply the listening contour after matching the source timbre,
            // before linked envelope compensation and true-peak protection.
            float gain = dbAmp(tone + contrast + c.pool[j].get(z.finish));
            Complex m = z.m[j] * gain, s = z.s[j] * gain;
            Complex a = m * c.pool[j].get(z.sendM), b = s * c.pool[j].get(z.sendS);
            pack(roomSpectrum, j, a + b, a - b);
            pack(centerSpectrum, j, m * c.pool[j].get(z.fundamental), m * c.pool[j].get(z.vocal));
            room.front(j, c.pool[j].get(z.front), s);
            pack(drySpectrum, j, m + s, m - s);
        }
        auto& out = reconstruct(t, drySpectrum, direct);
        auto& send = reconstruct(t, roomSpectrum, diffuse);
        auto& focused = reconstruct(t, centerSpectrum, center);
        if (t >= 3) {
            room.add(send, out);
            presence.add(focused, out);
        }
        return out;
    }

  private:
    Block& reconstruct(int t, Spectrum& spectrum, std::array<Block, 4>& overlap) {
        fft(spectrum, true);
        for (int q = 0; q < 4; q++) {
            Block& out = overlap[(t + q) % 4];
            if (q == 3)
                out.fill(0);
            for (int i = 0; i < Hop; i++) {
                int j = q * Hop + i;
                double w = c.hann[j] / (1.5 * N);
                out[2 * i] += static_cast<float>(spectrum[j].real() * w);
                out[2 * i + 1] += static_cast<float>(spectrum[j].imag() * w);
            }
        }
        return overlap[t % 4];
    }
};
} // namespace local6
