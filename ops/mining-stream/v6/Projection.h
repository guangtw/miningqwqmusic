#pragma once
#include "Contours.h"

namespace local6 {
inline void Contours::apply(int t, Spectra& z) {
    const auto& x = f[t];
    const auto& axis = c.axis;
    auto horizon = f.average(t, 24, &Frame::total);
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
            // Keep the consonant contour, but leave more of the backing in
            // the spaces between syllables, especially on exposed vocals.
            z.lead[k] = g * (g < 0.f ? .77f : .94f);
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
    auto context = f.average(t, 19, &Frame::context);
    float energy = std::accumulate(context.begin(), context.begin() + 7, 0.f) + 1.e-6f;
    float bass = 1.f - .36f * ramp(context[0] / energy, .33f, .72f);
    float bright = ramp((context[5] + context[6]) / energy, .045f, .19f);
    float sparkle = (1.f - .36f * bright) * (1.f - .66f * f.mean(t, 4, &Frame::hiss));
    auto singing = f.average(t, 7, &Frame::v);
    float vocalShare = f.mean(t, 19, &Frame::front) / (f.mean(t, 19, &Frame::main) + 1.e-6f);
    float exposed = ramp(vocalShare, .47f, .87f);
    // Dense stereo choruses need more direct sound, sparse verses less.
    float backing = ramp(context[12] / (context[11] + 1.e-6f), .065f, .31f);
    float chorus = backing * ramp(vocalShare, .12f, .43f);
    float instrumental = backing * (1.f - ramp(vocalShare, .11f, .42f));

    Band g, gs, weight, affinity, filtered, pm, ps, re, im;
    for (int k = 0; k < Bands; k++) {
        const auto& tone = c.tone[k];
        float a = x.pm[k], b = x.ps[k], v = x.v[k], s = b / (a + b + 1.e-7f), d = x.diff[k];
        float diffuse = clamp01(1 - (sq(x.cr[k]) + sq(x.ci[k])) / (possible[k] * b + 1.e-13f));
        float tail = ramp(horizon[k] / (a + b + .0007f * total + 1.e-5f), .97f, 3.f);
        // Coherent stereo instruments get the front speaker path. Only
        // diffuse energy excites the room. Neither path opens for mono,
        // pure difference, sub bass or a centered lead on its own.
        float decay = tail * tone.reflection * (1.f - v) * ramp(d, .12f, .73f) * ramp(s, .02f, .25f);
        float center = ramp(singing[k], .12f, .78f) * (1.f - ramp(s, .055f, .38f));
        float stereo = tone.room * ramp(s, .006f, .128f) * (1.f - ramp(s, .72f, .985f));
        float lead = clamp01(.65f * center + .65f * v);
        z.front[k] = .81f * stereo * (1.f - .91f * lead) * (1.f - .28f * d) * (1.f - .45f * onset);
        float field = stereo * ramp(d, .08f, .72f) * (1.f - .84f * onset) * (.91f + 1.02f * tail);
        field *= (1.f - .39f * tone.air) * (1.f - .22f * chorus);
        z.sendM[k] = .64f * field * sq(1.f - lead);
        z.sendS[k] = field * (1.f - .42f * lead);
        float impact = c.beat[k].get(drum) * (1.f - .6f * v);
        float sustain = lead * (1.f - .76f * onset) * (1.f - ramp(s, .24f, .52f));
        z.fundamental[k] = tone.foundation * bass * (1.f - .55f * v);
        z.vocal[k] = tone.vocal * (.54f * v + .46f * center) * (1.f - .29f * onset) *
                     (1.f - .56f * exposed + .64f * chorus) * (1.f - .16f * tone.focus);
        z.finish[k] = bass * ((7.12f + .63f * instrumental + 1.65f * impact) * tone.foundation + 1.47f * tone.warmth) +
                      (2.02f + .71f * lead + .76f * backing) * tone.chest + (.75f + .22f * center) * tone.body +
                      (.62f + .58f * center + .81f * backing) * tone.presence +
                      (.91f + .13f * center - .53f * bright * backing) * tone.clarity +
                      (5.21f + 1.57f * exposed - .81f * bright * backing) * sparkle * tone.air + .09f * decay - 4.05f;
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
        g[k] = common + beat * params[9] + room * params[10] +
               .24f * sustain * tone.vocal * (.75f + .50f * tail);
        gs[k] = lateral * params[11] * (lateral > 0.f ? .66f : 1.f) -
                tone.vocal * (.61f * sustain + .57f * ramp(d, .06f, .7f)) -
                (tone.room + .95f * tone.air) * (1.48f + 2.1f * backing) * (1.f - .97f * tail) *
                    ramp(d, .12f, .75f) -
                3.25f * (tone.foundation + .47f * tone.warmth) * (1.f - ramp(s, .45f, .78f));
        weight[k] = std::pow(x.m[k] + x.s[k] + origin, c.smooth.power);
        affinity[k] = std::tanh(2.1f * (voice + .4f * focus - .18f));
        // Project a small residual away from the dominant stereo axis.
        float large = .5f * (x.trace[k] + std::sqrt(sq(x.am[k] - x.as[k]) + 4 * (sq(x.ar[k]) + sq(x.ai[k]))));
        float old = ramp(age[k] / (x.trace[k] + .001f * trace + 1.e-6f), 1.f, 3.f);
        float factor = tone.expansion * space * (1 - axis.protect * v) *
                       (axis.gate + (1 - axis.gate) * ramp(d, .015f, .66f));
        factor *= (1 + axis.decay * (old - .29f)) / (large + trace * .00025f + 1.e-6f);
        // Shift some of the projection from constant lateral spread to
        // diffuse tails. Preserve the original stereo axis on transients.
        factor *= .58f + .26f * decay;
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
