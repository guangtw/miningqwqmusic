#pragma once
#include "Contours.h"

namespace local6 {
inline void mixBands(const NeuralMix& mixer, const Frame& x, const Band& horizon, Spectra& z) {
    const float total = sum(x.total);
    const float floor = total / Bands * .0007f + 1.e-5f;
    const float vocal = dot(x.v, x.pm) / (total + 1.e-7f);
    const float low = std::accumulate(x.total.begin(), x.total.begin() + 13, 0.f) / (total + 1.e-7f);
    z.patch.fill(0);
    for (int k = 0; k < Bands; ++k) {
        const float local = x.total[k], now = x.m[k] + x.s[k];
        const float share = x.ps[k] / (local + 1.e-7f);
        const float position = 2.f * k / (Bands - 1) - 1.f;
        const float diff = x.diff[k];
        const Row<12> a{x.v[k], vocal, share, diff, x.width, local / (local + total / Bands + 1.e-7f),
                        low, (local - horizon[k]) / (local + horizon[k] + floor),
                        (now - local) / (now + local + floor), position, sq(position),
                        4.f * diff * share * (1.f - share)};
        const auto gain = mixer.predict(a);
        const float gate = diff * ramp(share, .002f, .065f) * (1.f - ramp(share, .66f, .98f));
        // Preserve the association of energy with voice and direction
        // when reducing 98 bands to fourteen time-series inputs.
        auto out = z.patch.data() + (k / 7) * 16;
        for (float item : a)
            *out++ += item;
        for (int j : {0, 2, 3, 8})
            *out++ += a[j] * a[5];
        z.voiceDelta[k] = a[0] - vocal;
        z.sideDelta[k] = share - .26f;
        z.mixGate[k] = gate;
        z.mixMid[k] = gain[0];
        z.mixSide[k] = gain[1];
    }
    for (float& value : z.patch)
        value /= 7.f;
}

inline void Contours::apply(int t, Spectra& z) {
    const auto& x = f[t];
    const auto& axis = c.axis;
    auto horizon = f.average(t, 24, &Frame::total);
    if (c.mixer.enabled)
        mixBands(c.mixer, x, horizon, z);
    auto possible = f.average(t, 4, &Frame::potential);
    auto pin = f.average(t, 4, &Frame::near);
    auto age = f.average(t, 23, &Frame::trace);
    auto mean = f.average(t, 6, &Frame::offset);
    auto mod = f.average(t, 11, &Frame::modulation);
    Controls params;
    for (int k = 0; k < 12; k++)
        params[k] = (1 + mod[k]) * c.coefficients[k];
    float total = sum(x.total) / Bands;
    // Preserve the level of a sustained, already centered lead.
    if (c.lead.scale > 0) {
        auto v = f.average(t, c.leadHold, &Frame::exposed);
        auto all = f.average(t, c.leadHold, &Frame::baseLead);
        for (int k = 0; k < Bands; k++) {
            float anchor = v[k] / (all[k] + total * .00025f + 1.e-6f);
            const float now = x.lead[k];
            float delta = now - c.lead.local * anchor;
            if (c.adapted) {
                const float active = ramp(anchor, .013f, .071f) * (1 - ramp(anchor, .116f, .548f));
                const float cue = ramp(now, .008f, .164f) * (1 - .52f * ramp(now, .28f, .78f));
                delta += c.support[k] * active * cue;
            }
            float g = delta * c.contrast[k] * c.lead.scale;
            if (c.adapted) {
                const float base = g;
                g += c.slopes[0][k] * std::clamp(base, -.56f, 0.f);
                g += c.slopes[1][k] * std::clamp(base, 0.f, .163f);
                g += c.slopes[2][k] * std::clamp(base - .163f, 0.f, .324f);
                g += c.slopes[3][k] * std::clamp(base - .487f, 0.f, .537f);
            }
            z.lead[k] = g;
        }
    } else
        z.lead.fill(0);
    Beat drum = x.drum;
    constexpr int lag[] = {1, 2, 4, 6, 8};
    for (int j = 0; j < 5; j++) {
        const auto& prior = f[t - lag[j]];
        for (int k = 0; k < Pulses; k++)
            drum[k] = std::max(drum[k], prior.drum[k] * c.hold[j]);
    }
    for (float& u : drum)
        u = (1 - c.pulse.body) * u + c.pulse.body * x.density;
    float onset = .6f * x.attack + .4f * f.mean(t, 1, &Frame::attack);

    float amount = f.mean(t, 23, &Frame::earSide) / std::max(1.e-5f, f.mean(t, 23, &Frame::ear));
    float ceiling = (1 - .61f * ramp(f.mean(t, 20, &Frame::width), .10f, .42f)) *
                    (1.06f - .43f * ramp(amount, .06f, .29f));
    float fraction = f.mean(t, 17, &Frame::lateral) / (f.mean(t, 17, &Frame::whole) + 1.e-6f);
    auto reserve = [&](float Frame::* side, float Frame::* both) {
        float width = f.mean(t, 21, side) / std::max(1.e-6f, f.mean(t, 21, both));
        return 1 + axis.reserve * (.138f - .89f * ramp(width, .079f, .251f));
    };
    float protection = reserve(&Frame::reserveSide, &Frame::reserve);
    float space = (1.04f - .71f * ramp(fraction, .09f, .35f)) * reserve(&Frame::spatialSide, &Frame::spatial);
    float trace = x.whole / Bands;
    float origin = (sum(x.m) + sum(x.s)) / Bands * .002f + 1.e-8f;

    Band g, gs, weight, affinity, filtered, pm, ps, re, im;
    for (int k = 0; k < Bands; k++) {
        const auto& tone = c.tone[k];
        float a = x.pm[k], b = x.ps[k], v = x.v[k], s = b / (a + b + 1.e-7f), d = x.diff[k];
        float diffuse = clamp01(1 - (sq(x.cr[k]) + sq(x.ci[k])) / (possible[k] * b + 1.e-13f));
        float tail = ramp(horizon[k] / (a + b + .0007f * total + 1.e-5f), .97f, 3.f);
        float bed = ceiling * tone.room;
        float room = bed * ramp(s, .015f, .44f) * (1 - .73f * v) * (1 - .63f * ramp(s, .79f, .995f)) *
                     (.98f + .20f * tail);
        float lateral = bed * ramp(s, .012f, .103f) * (1 - ramp(s, .8f, .995f)) * ramp(diffuse, .19f, .86f) *
                        (1 - .4f * v) * (.96f + .15f * tail);
        float shape = (.55f + 1.55f * tail) * (1 - .72f * v) * tone.reflection * tone.color;
        room = axis.original * room + axis.lift * shape * ramp(clamp01(4 * d * s * (1 - s)), .045f, .67f);
        room *= .38f + .62f * protection;
        lateral = lateral * axis.keep * tone.color * protection -
                  axis.pin * tone.reflection * pin[k] * ramp(d, .015f, .18f);
        float beat = c.pulse.classic * onset * tone.transient +
                     c.pulse.boost * c.beat[k].get(drum) * tone.pulse * (1 - tone.pulseMask * v);
        float common = 0;
        for (int j = 0; j < 6; j++)
            common += params[j] * (tone.spectral[j] - .62f * mean[j]);
        float voice = (x.vocal[k] - .62f * mean[6]) * (1 + mod[6]);
        float focus = (x.focus[k] - .62f * mean[7]) * (1 + mod[7]);
        common += voice * c.coefficients[6] + focus * c.coefficients[7] +
                  (x.fricative[k] - .62f * mean[8]) * params[8];
        g[k] = common + beat * params[9] + room * params[10];
        gs[k] = lateral * params[11];
        weight[k] = std::pow(x.m[k] + x.s[k] + origin, c.smooth.power);
        affinity[k] = std::tanh(2.1f * (voice + .4f * focus - .18f));
        // Project a small residual away from the dominant stereo axis.
        float large = .5f * (x.trace[k] + std::sqrt(sq(x.am[k] - x.as[k]) + 4 * (sq(x.ar[k]) + sq(x.ai[k]))));
        float old = ramp(age[k] / (x.trace[k] + .001f * trace + 1.e-6f), 1.f, 3.f);
        float factor = tone.expansion * space * (1 - axis.protect * v) *
                       (axis.gate + (1 - axis.gate) * ramp(d, .015f, .66f));
        factor *= (1 + axis.decay * (old - .29f)) / (large + trace * .00025f + 1.e-6f);
        pm[k] = x.am[k] * factor;
        ps[k] = x.as[k] * factor;
        re[k] = x.ar[k] * factor;
        im[k] = x.ai[k] * factor;
    }
    for (int k = 0; k < Bands; k++) {
        float numerator = 0, denominator = 0;
        float scale = c.smooth.affinity * affinity[k];
        for (int i = 0; i < Bands; i++) {
            float w = c.spread[k][i] * weight[i] * (1 + scale * affinity[i]);
            denominator += w;
            numerator += w * g[i];
        }
        filtered[k] = g[k] + c.region[k] * (numerator / std::max(1.e-12f, denominator) - g[k]);
    }
    auto bound = [&](Complex delta, Complex dry) {
        float power = std::norm(dry);
        delta *= std::min(1.f, std::sqrt(power) / (std::sqrt(std::norm(delta)) + 1.e-7f));
        Complex same = dry * clamp01((std::conj(dry) * delta).real() / (power + 1.e-8f));
        return delta + axis.phase * (same - delta);
    };
    float change = dbAmp(std::clamp(c.coefficients[11], 0.f, 2.4f)) - 1.f;
    Band early{};
    if (c.early.amount > 0.f)
        early = f.average(t, 2, &Frame::earlyGain);
    for (int j = 0; j < Bins; j++) {
        const auto& e = c.pool[j];
        Complex cross(e.get(re), e.get(im));
        Complex mid = z.m[j], side = z.s[j];
        Complex dm = bound(mid * e.get(ps) - cross * side, mid) * axis.mid;
        Complex ds = bound(side * e.get(pm) - std::conj(cross) * mid, side) * axis.side;
        float m = std::norm(mid), s = std::norm(side), mix = m + s + 1.e-8f;
        float trust = ramp(s / mix, .002f, .066f) * ramp(m / mix, .007f, .078f);
        trust *= 1 - ramp(std::abs((mid * std::conj(side)).real()) * 2 / mix, .82f, .998f);
        float gain = e.get(filtered);
        float main = dbAmp(std::clamp(gain, -3.f, 4.f)),
              ambient = dbAmp(std::clamp(gain + e.get(gs), -3.f, 5.f));
        float add = main * change * (1 - axis.guard * (1 - trust));
        z.m[j] = mid * main + dm * add;
        z.s[j] = side * ambient + ds * add;
        if (c.early.amount > 0.f) {
            float lift = std::clamp(c.early.amount * e.get(early), 0.f, 1.55f) * main * change;
            z.m[j] += lift * mid;
            z.s[j] += lift * side;
        }
    }
}
} // namespace local6
