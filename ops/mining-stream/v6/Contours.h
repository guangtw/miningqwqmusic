#pragma once
#include "Analysis.h"

namespace local6 {
// Every moving average replicates the endpoints of its own input. In particular,
// smoothing a second time must not extrapolate the signal or its endpoint slope.
class Contours {
    const Profile& c;
    History<Frame> f;
    static float noise(const Frame& x) { return (sum(x.m) + sum(x.s)) * (.00018f / Bands) + 1.e-7f; }
    // Use only the broad-band variant of early_axis.py here. The energy
    // weighting is computed once per observation. All 15-frame averages
    // use the same endpoint convention, including the initial ten frames.
    void direction(int t) {
        Frame& x = f[t];
        const int center = std::max(0, t - 10);
        Band ma = f.average(center, 7, &Frame::voteM), mb = f.average(center, 7, &Frame::voteS);
        Band mu = f.average(center, 7, &Frame::voteR), mv = f.average(center, 7, &Frame::voteI);
        Band w = f.average(center, 7, &Frame::vote);
        const auto& a = c.early;
        const float floor = noise(x);
        for (int k = 0; k < Bands; k++) {
            const float total = ma[k] + mb[k], eps = floor * w[k];
            const float axis = std::sqrt(sq(ma[k] - mb[k]) + 4 * (sq(mu[k]) + sq(mv[k])));
            const float low = std::max(.5f * (total - axis), 0.f);
            const float inv = 1.f / (axis + .16f * total + eps);
            const float energy = x.m[k] + x.s[k];
            const float residual = x.m[k] * ((mb[k] - low) * inv) + x.s[k] * ((ma[k] - low) * inv) -
                                   2.f * (x.re[k] * (mu[k] * inv) + x.im[k] * (mv[k] * inv));
            const float contrast = clamp01(residual / (energy + 1.e-7f));
            const float ratio = total / ((energy + floor) * w[k] + eps);
            const float age = ramp(ratio, .55f, 2.55f);
            const float weaker = ramp(ratio, .036f, .44f) * (1.f - ramp(ratio, 70.f, 350.f));
            const float band =
                (1.f - a.protect * x.v[k]) * c.tone[k].earlyBand * ramp(axis / (total + eps), .12f, .74f);
            x.earlyGain[k] = band * weaker * (1.f - a.late + a.late * age * 1.7f) * contrast;
        }
    }
    void covariance(int t) {
        Frame& x = f[t];
        if (c.early.amount > 0.f) {
            float floor = noise(x);
            for (int k = 0; k < Bands; k++) {
                float w = std::pow(x.m[k] + x.s[k] + floor, c.early.bias);
                x.vote[k] = w;
                x.voteM[k] = w * x.m[k];
                x.voteS[k] = w * x.s[k];
                x.voteR[k] = w * x.re[k];
                x.voteI[k] = w * x.im[k];
            }
        }
        x.pm = f.average(t, 4, &Frame::m);
        x.ps = f.average(t, 4, &Frame::s);
        x.cr = f.average(t, 4, &Frame::re);
        x.ci = f.average(t, 4, &Frame::im);
        x.v = f.average(t, 2, &Frame::raw);
        auto& summary = x.context;
        for (int k = 0; k < Bands; k++) {
            float m = x.pm[k], s = x.ps[k], h = c.hz[k];
            const auto& tone = c.tone[k];
            float a = x.total[k] = m + s;
            x.v[k] = .38f * x.raw[k] + .62f * x.v[k];
            float v = x.v[k];
            x.potential[k] = x.m[k] * (1 - .91f * v);
            float d = x.diff[k] = clamp01(1 - (sq(x.cr[k]) + sq(x.ci[k])) / (m * s + 1.e-13f));
            if (h >= 160 && h <= 4000) {
                x.main += x.m[k];
                x.front += x.m[k] * v;
                if (h > 1500)
                    x.edge += x.m[k] * v;
            }
            x.ear += a * tone.ear;
            x.earSide += s * tone.ear;
            x.reserve += a * tone.widthEq;
            x.reserveSide += s * tone.widthEq;
            int band = tone.segment;
            if (band >= 0)
                summary[band] += a;
            if (band >= 2 && band < 6)
                summary[band + 5] += m * v;
            if (h > 145 && h < 8200) {
                summary[11] += a;
                summary[12] += s;
                summary[13] += s * d;
            }
            if (h > 1600 && h < 7800)
                summary[14] += s;
            summary[15] += m * v * (1 - v);
        }
        float all = sum(x.total);
        x.width = sum(x.ps) / std::max(all, 1.e-7f);
        float amount = std::accumulate(summary.begin(), summary.begin() + 7, 0.f) + 1.e-6f;
        for (int j = 0; j < 7; j++)
            summary[16] += sq(summary[j] / amount);
        if (c.lead.scale > 0) {
            Band power, activity, raw;
            float floor = all / Bands * .00025f + 1.e-6f;
            for (int k = 0; k < Bands; k++) {
                power[k] = std::pow(x.total[k] + floor, c.lead.exponent);
                float confidence = x.pm[k] / (x.total[k] + floor);
                raw[k] = x.v[k] * (1 - c.lead.width * (1 - confidence));
                activity[k] = raw[k] * power[k];
            }
            for (int k = 0; k < Bands; k++) {
                float local = dot(activity, c.local[k]) / std::max(1.e-8f, dot(power, c.local[k]));
                x.relative[k] = local + c.lead.keep * (raw[k] - local);
            }
        }
    }
    void aperture(int t) {
        Frame& x = f[t];
        int r = c.axisWindow;
        x.am = f.average(t, r, &Frame::m);
        x.as = f.average(t, r, &Frame::s);
        x.ar = f.average(t, r, &Frame::re);
        x.ai = f.average(t, r, &Frame::im);
        for (int k = 0; k < Bands; k++) {
            x.trace[k] = x.am[k] + x.as[k];
            x.whole += x.trace[k];
            x.lateral += x.as[k];
            x.spatial += x.trace[k] * c.tone[k].widthEq;
            x.spatialSide += x.as[k] * c.tone[k].widthEq;
        }
    }
    void emphasis(int t) {
        Frame& x = f[t];
        Band local = f.average(t, c.leadAttack, &Frame::relative), weighted;
        for (int k = 0; k < Bands; k++) {
            x.lead[k] = .18f * x.relative[k] + .82f * local[k];
            weighted[k] = x.lead[k] * x.total[k];
        }
        for (int k = 0; k < Bands; k++) {
            x.exposed[k] = dot(weighted, c.broad[k]);
            x.baseLead[k] = dot(x.total, c.broad[k]);
        }
    }
    void detector(int t) {
        Frame& x = f[t];
        auto before = [&](int n, float Frame::* member) {
            float e = 0;
            for (int j = t - n; j < t; j++)
                e += f[j].*member;
            return e / n;
        };
        x.hiss = ramp(x.sib / (x.base + .13f * f.mean(t, 7, &Frame::base) + 1.e-6f), .025f, .265f);
        float beat = ramp(x.bass / (before(6, &Frame::bass) + .12f * f.mean(t, 12, &Frame::bass) + 1.e-6f),
                          1.34f, 5.2f);
        float tap = ramp(x.upper / (before(5, &Frame::upper) + .1f * f.mean(t, 10, &Frame::upper) + 1.e-6f),
                         1.75f, 6.6f);
        x.attack = std::max(beat, .82f * tap * (1 - .72f * x.hiss));
        auto old = f.average(std::max(0, t - 5), 3, &Frame::pulse), local = f.average(t, 12, &Frame::pulse);
        float floor = .00015f * sum(local) + 1.e-5f;
        float active = 0, count = 0;
        for (int k = 0; k < Pulses; k++) {
            x.event[k] = ramp(x.pulse[k] / (old[k] + .12f * local[k] + floor), 1.28f, 4.1f);
            float band = clamp01(std::pow(x.pulse[k] / (local[k] + floor), .28f));
            active += band * x.event[k];
            count += band;
        }
        x.density = .44f + .56f * ramp(active / (count + .001f), .06f, .49f);
    }
    void speech(int t) {
        Frame& x = f[t];
        float front = f.mean(t, 9, &Frame::front);
        float forward = ramp(front / std::max(f.mean(t, 9, &Frame::main), 1.e-6f), .48f, .94f);
        float present = ramp(f.mean(t, 9, &Frame::edge) / std::max(front, 1.e-6f), .14f, .46f);
        float hiss = f.mean(t, 1, &Frame::hiss);
        auto vLocal = f.average(t, 5, &Frame::v);
        for (int k = 0; k < Bands; k++) {
            float v = x.v[k];
            auto& tone = c.tone[k];
            x.vocal[k] = v * tone.vocal * (1 - .22f * forward) * (.79f + .36f * v);
            x.focus[k] = v * tone.focus * (1 - .64f * present) * (1 - .26f * forward) * (.85f + .31f * v);
            x.fricative[k] = -hiss * (.38f + .62f * v) * tone.hiss;
            float weight = (x.m[k] + x.s[k]) * tone.ear;
            for (int j = 0; j < 6; j++)
                x.common[j] += weight * tone.spectral[j];
            x.common[6] += weight * x.vocal[k];
            x.common[7] += weight * x.focus[k];
            x.common[8] += weight * x.fricative[k];
            x.common[9] += weight;
            x.near[k] = (1 - ramp(x.ps[k] / (x.total[k] + 1.e-8f), .003f, .092f)) *
                        ramp(x.diff[k], .09f, .63f) * ramp(vLocal[k], .15f, .89f);
        }
        Beat events = f.average(t, 1, &Frame::event);
        for (int k = 0; k < Pulses; k++)
            x.drum[k] = (.42f * events[k] + .58f * x.event[k]) * x.density;
    }
    void policy(int t) {
        Row<17> x = f.average(t, 19, &Frame::context);
        constexpr float eps = 1.e-6f;
        float energy = std::accumulate(x.begin(), x.begin() + 7, 0.f) + eps;
        float lead = std::accumulate(x.begin() + 7, x.begin() + 11, 0.f) + eps;
        for (int k = 7; k < 11; k++)
            x[k] /= x[k - 5] + eps;
        for (int k = 0; k < 7; k++)
            x[k] = std::log1p(50 * x[k] / energy);
        x[13] /= x[12] + eps;
        x[14] /= x[12] + eps;
        x[12] /= x[11] + eps;
        x[11] = lead / energy;
        x[15] /= energy;
        c.policy.apply(x, f[t].modulation);
    }
    void center(int t) {
        Row<10> average = f.average(t, 19, &Frame::common);
        for (int k = 0; k < 9; k++)
            f[t].offset[k] = average[k] / std::max(1.e-4f, average[9]);
    }

  public:
    static constexpr int delay = 40;
    Contours(const Profile& curves, int length) : c(curves), f(96, length) {}
    Frame& raw(int t) { return f[t]; }
    void advance(int now) {
        auto step = [&](int lag, void (Contours::*fn)(int)) {
            int index = now - lag;
            if (index >= 0 && index <= f.end)
                (this->*fn)(index);
        };
        step(4, &Contours::covariance);
        if (c.early.amount > 0.f)
            step(11, &Contours::direction);
        step(c.axisWindow, &Contours::aperture);
        if (c.lead.scale > 0)
            step(4 + c.leadAttack, &Contours::emphasis);
        step(12, &Contours::detector);
        step(13, &Contours::speech);
        step(23, &Contours::policy);
        step(32, &Contours::center);
    }
    void apply(int t, Spectra& z);
};
} // namespace local6
