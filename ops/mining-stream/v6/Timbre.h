#pragma once
#include "Projection.h"

namespace local6 {
struct ToneFrame {
    Curve input, output, weights, correction, smoothed;
    float dry, wet, common;
};
class Timbre {
    const Profile& c;
    History<ToneFrame> f;
    Spectrum spectrum;
    std::array<Block, 4> overlap{};
    const Transform& fft;

  public:
    Timbre(const Profile& p, int length, const Transform& transform)
        : c(p), f(2 * (p.window + p.taper) + 6, length), fft(transform) {}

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
    const Block& synthesize(int t, const History<Spectra>& frames) {
        const auto& z = frames[t];
        Band midGain, sideGain, earLevel, earPhase;
        if (c.mixer.enabled) {
            // Control tracks stay inside the existing timbre lookahead.
            // Do not sum in delayed audio or change the center phase.
            auto smooth = [](const Band& src, Band& out) {
                for (int k = 0; k < Bands; ++k)
                    out[k] = .25f * (src[std::max(0, k - 1)] + 2.f * src[k] + src[std::min(Bands - 1, k + 1)]);
            };
            smooth(frames.average(t, 2, &Spectra::mixMid), midGain);
            smooth(frames.average(t, 2, &Spectra::mixSide), sideGain);
            smooth(frames.average(t, 5, &Spectra::earLevel), earLevel);
            smooth(frames.average(t, 5, &Spectra::earPhase), earPhase);
        }
        Curve delta = f.average(t, c.taper, &ToneFrame::correction);
        float offset = dot(delta, f[t].smoothed) / (f[t].common + 1.e-6f);
        float voice = std::clamp(c.coefficients[6], 0.f, 2.6f) / 1.80f;
        for (int j = 0; j < Bins; j++) {
            float tone = dot(delta, c.correct[j]) - offset;
            float contrast = std::clamp(c.pool[j].get(z.lead) * voice, -1.45f, 1.64f);
            float gain = dbAmp(tone + contrast);
            Complex mid = z.m[j], side = z.s[j];
            if (c.mixer.enabled) {
                mid *= dbAmp(c.pool[j].get(midGain));
                side *= dbAmp(c.pool[j].get(sideGain));
                float phase = (j == 0 || j == N / 2) ? 0.f : c.pool[j].get(earPhase);
                side *= std::polar(dbAmp(c.pool[j].get(earLevel)), phase);
            }
            Complex l = (mid + side) * gain, r = (mid - side) * gain;
            spectrum[j] = {l.real() - r.imag(), l.imag() + r.real()};
            if (j > 0 && j < N / 2)
                spectrum[N - j] = {l.real() + r.imag(), r.real() - l.imag()};
        }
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
