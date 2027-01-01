#pragma once
#include "Profile.h"
#include "Radix2.h"

namespace local6 {
using Transform = mining::Radix2<N>;
using Spectrum = std::array<std::complex<double>, N>;
struct Spectra {
    std::array<Complex, Bins> m, s;
    Band lead;
    Band mixMid, mixSide;
    Band voiceDelta, sideDelta, mixGate;
    Row<14 * 16> patch;
    Band earLevel, earPhase;
};

struct Frame {
    Band m, s, re, im, raw;
    // Weighted earlier direction and the common gain it controls.
    Band voteM, voteS, voteR, voteI, vote, earlyGain;
    Beat pulse;
    float bass, upper, base, sib;
    // +/- 4 frames
    Band pm, ps, cr, ci, v, diff, potential, total;
    float width, main, front, edge, ear, earSide, reserve, reserveSide;
    Row<17> context;
    Band relative;
    // independent projection aperture
    Band am, as, ar, ai, trace;
    float whole, lateral, spatial, spatialSide;
    // onset detector
    float hiss, attack, density;
    Beat event, drum;
    // linked vocal contour
    Band vocal, focus, fricative, near, lead, exposed, baseLead;
    Row<10> common;
    Curve offset;
    Controls modulation;
};

class Analysis {
    Spectrum data;
    Row<320> index, logIndex;
    CompactNet& net;
    const Profile& c;
    const Transform& transform;
    Row<320> mask{};
    std::array<Block, 4> previous{};

  public:
    Analysis(CompactNet& n, const Profile& p, const Transform& fft) : net(n), c(p), transform(fft) {
        for (int k = 0; k < 320; k++) {
            index[k] = static_cast<float>(k) / 160 - 1;
            logIndex[k] = std::log2(k + 1.f) * .25f - 1;
        }
    }
    const Row<320>& ratio() const { return mask; }

    void run(int t, const Block& input, Spectra& z) {
        previous[t % 4] = input;
        // Pack mid and side as the real and imaginary input of a single FFT.
        for (int r = 0; r < 4; r++) {
            const Block& src = previous[(t + 1 + r) % 4];
            for (int i = 0; i < Hop; i++) {
                float l = src[2 * i], right = src[2 * i + 1];
                double gain = .5 * c.hann[r * Hop + i];
                data[r * Hop + i] = {gain * (l + right), gain * (l - right)};
            }
        }
        std::fill(data.begin() + Window, data.end(), std::complex<double>{});
        transform(data);
        Row<320> m{}, s{}, re{}, im{};
        for (int j = 0; j < Bins; j++) {
            auto direct = data[j], mirror = std::conj(data[(N - j) % N]);
            Complex u = z.m[j] = static_cast<Complex>((direct + mirror) * .5);
            Complex v = z.s[j] = static_cast<Complex>((direct - mirror) * std::complex<double>(0, -.5));
            if (j < 960) {
                Complex cross = u * std::conj(v);
                int k = j < 192 ? j : 192 + (j - 192) / 6;
                m[k] += std::norm(u);
                s[k] += std::norm(v);
                re[k] += cross.real();
                im[k] += cross.imag();
            }
        }
        float energy = 0;
        for (int k = 0; k < 320; k++)
            energy += m[k] + s[k];
        float norm = std::log2(energy + .001f);
        float* feature = net.input();
        for (int k = 0; k < 320; k++) {
            float lm = std::log2(m[k] + 1.e-6f), ls = std::log2(s[k] + 1.e-6f);
            float den = m[k] + s[k] + 1.e-5f;
            float* x = feature + (k / 4) * 32 + (k % 4);
            x[0] = std::clamp((lm - norm + 11) / 6, -3.f, 2.f);
            x[4] = std::clamp((ls - norm + 14) / 6, -3.f, 2.f);
            x[8] = std::clamp((lm - ls) / 8, -2.f, 2.f);
            x[12] = (m[k] - s[k]) / den;
            x[16] = 2 * std::abs(re[k]) / den;
            x[20] = 2 * std::abs(im[k]) / den;
            x[24] = index[k];
            x[28] = logIndex[k];
        }
    }
    void collect(const float* logit, Frame& dst, const Spectra& z) {
        dst = Frame{};
        Row<320> m{};
        Row<Bins> pm, ps;
        Band magnitude{};
        for (int j = 0; j < Bins; j++) {
            pm[j] = std::norm(z.m[j]);
            ps[j] = std::norm(z.s[j]);
            if (j < 960)
                m[j < 192 ? j : 192 + (j - 192) / 6] += pm[j];
            Complex cross = z.m[j] * std::conj(z.s[j]);
            const auto& band = c.pool[j];
            band.add(dst.m, pm[j]);
            band.add(dst.s, ps[j]);
            band.add(dst.re, cross.real());
            band.add(dst.im, cross.imag());
            band.add(magnitude, std::sqrt(pm[j]));
            c.events[j].add(dst.pulse, pm[j] + ps[j]);
        }
        for (int k = 0; k < 320; k++)
            mask[k] = m[k] < 1.e-7f ? 0.f : sigmoid(logit[k]);
        for (int j = 0; j < Bins; j++) {
            float p = mask[std::min(319, j < 192 ? j : 192 + (j - 192) / 6)];
            c.pool[j].add(dst.raw, std::sqrt(pm[j]) * p);
            if (j >= 205 && j < 412)
                dst.sib += pm[j] * p;
        }
        for (int k = 0; k < Bands; k++)
            dst.raw[k] /= magnitude[k] + 1.e-5f;
        auto power = [&](int a, int b) {
            float e = 0;
            for (int j = a; j < b; j++)
                e += pm[j] + ps[j];
            return e;
        };
        dst.bass = power(2, 8) + .16f * power(8, 162);
        dst.upper = power(15, 410);
        dst.base = power(9, 192);
    }
};
} // namespace local6
