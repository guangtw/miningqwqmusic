#pragma once
#include "CompactNet.h"
#include <complex>
#include <numeric>

namespace local6 {
constexpr int Hop = 480, Window = 1920, N = 2048, Bins = N / 2 + 1, Bands = 98, Pulses = 28;
using Complex = std::complex<float>;
template <size_t n> using Row = std::array<float, n>;
using Band = Row<Bands>;
using Block = Row<2 * Hop>;
using Beat = Row<Pulses>;
using Curve = Row<9>;
using Controls = Row<12>;

inline float ramp(float x, float lo, float hi) {
    float a = std::clamp((x - lo) / (hi - lo), 0.f, 1.f);
    return a * a * (3.f - 2.f * a);
}
inline float bell(float x, float center, float width) {
    float d = std::log2(std::max(1.f, x) / center) / width;
    return std::exp(-.5f * d * d);
}
inline float sq(float v) {
    return v * v;
}
inline float clamp01(float x) {
    return std::clamp(x, 0.f, 1.f);
}
inline float dbAmp(float db) {
    return std::exp(db * .1151292546497023f);
}
template <size_t size> inline float dot(const Row<size>& x, const Row<size>& y) {
    return std::inner_product(x.begin(), x.end(), y.begin(), 0.f);
}
template <size_t size> inline float sum(const Row<size>& x) {
    return std::accumulate(x.begin(), x.end(), 0.f);
}
template <size_t size> void load(Weights& w, Row<size>& x) {
    w.vector(x.data(), x.size());
}
template <size_t rows, size_t cols> void load(Weights& w, std::array<Row<cols>, rows>& a) {
    for (auto& x : a)
        load(w, x);
}
struct Pair {
    int k = 0;
    float lo = 0, hi = 0;
    void read(Weights& w, int size) {
        Row<3> e;
        load(w, e);
        k = static_cast<int>(e[0]);
        lo = e[1];
        hi = e[2];
        require(k >= 0 && k + 1 < size && lo >= 0 && lo <= 1 && hi >= 0 && hi <= 1);
    }
    template <size_t size> void add(Row<size>& dst, float val) const {
        dst[k] += val * lo;
        dst[k + 1] += val * hi;
    }
    template <size_t size> float get(const Row<size>& x) const { return lo * x[k] + hi * x[k + 1]; }
};

// Derived constants are computed once, not at audio rate.
struct Tone {
    Row<6> spectral;
    float ear, widthEq, vocal, focus, hiss, transient, pulse, pulseMask;
    float room, reflection, color, expansion, earlyBand;
    int segment = -1;
    void init(float h, float attention) {
        earlyBand = ramp(h, 178, 390) * (1.f - ramp(h, 6120, 10700)) * (.74f + .31f * bell(h, 1050, 1.2f));
        spectral = {{bell(h, 67, .90f) * ramp(h, 18, 42), bell(h, 211, .72f), bell(h, 530, .68f),
                     bell(h, 2310, .73f), ramp(h, 3060, 5300) * (1 - ramp(h, 14700, 22200)),
                     bell(h, 11800, .59f) * (1 - ramp(h, 16300, 21700))}};
        constexpr int edges[] = {35, 108, 195, 410, 1320, 3940, 9000, 16500};
        for (int k = 0; k < 7; k++)
            if (h >= edges[k] && h < edges[k + 1])
                segment = k;
        ear = ramp(h, 50, 120) * (1 + 1.44f * ramp(h, 1160, 3220));
        widthEq = ramp(h, 25, 104) * (1 + 1.45f * ramp(h, 1140, 3390));
        vocal = ramp(h, 76, 225) * (1 - ramp(h, 3100, 6600)) * (1 + .22f * bell(h, 780, .90f)) *
                (1 + .045f * bell(h, 980, .95f));
        focus = bell(h, 2350, .79f) * (1 - ramp(h, 3550, 5900)) * (1 - .23f * ramp(h, 2780, 5180));
        hiss = bell(h, 6680, .45f);
        transient = .65f + .35f * bell(h, 114, 1.51f);
        pulse = (.62f + .38f * bell(h, 136, 1.55f)) * ramp(h, 20, 44) * (1 - .70f * ramp(h, 5200, 10400));
        pulseMask = .86f * ramp(h, 90, 220);
        room = ramp(h, 130, 365) * (1 - ramp(h, 7800, 13900));
        reflection = ramp(h, 153, 410) * (1 - ramp(h, 6640, 12200));
        color = 1 + attention * (.34f * bell(h, 580, 1.1f) - .52f * ramp(h, 1350, 4800));
        expansion = ramp(h, 156, 377) * (1 - ramp(h, 7550, 13600)) *
                    (1 + attention * (.47f * bell(h, 580, 1.03f) - .58f * ramp(h, 1280, 4920)));
    }
};

struct Policy {
    Row<17> mean, scale;
    Controls limits, b2;
    std::array<Row<17>, 20> w1;
    Row<20> b1;
    std::array<Row<20>, 12> w2;
    void read(Weights& w) {
        load(w, mean);
        load(w, scale);
        load(w, limits);
        load(w, w1);
        load(w, b1);
        load(w, w2);
        load(w, b2);
        for (auto v : scale)
            require(v > 0);
    }
    void apply(Row<17> x, Controls& result) const {
        Row<20> hidden;
        for (int k = 0; k < 17; k++)
            x[k] = std::clamp((x[k] - mean[k]) / scale[k], -3.f, 3.f);
        for (int k = 0; k < 20; k++)
            hidden[k] = silu(dot(x, w1[k]) + b1[k]);
        for (int k = 0; k < 12; k++)
            result[k] = std::tanh(dot(hidden, w2[k]) + b2[k]) * limits[k];
    }
};

// Per-band residual. Both layers and their biases are fitted to paired
// waveforms. The side channel shares the main gain plus a gated difference.
struct NeuralMix {
    bool enabled = false;
    std::array<Row<12>, 24> input;
    Row<24> bias;
    std::array<Row<24>, 2> output;
    Row<2> offset;
    Row<3> reserve{};
    Row<1> responseBias;
    std::array<Row<12>, 24> focusInput;
    std::array<Row<24>, 24> focusLayer;
    Row<24> focusBias, focusBias2, focusOutput;
    void read(Weights& w) {
        w.tag("MQMIX004");
        load(w, input);
        load(w, bias);
        load(w, output);
        load(w, offset);
        load(w, reserve);
        load(w, focusInput);
        load(w, focusBias);
        load(w, focusLayer);
        load(w, focusBias2);
        load(w, focusOutput);
        load(w, responseBias);
        require(reserve[0] >= 1.f && reserve[0] <= 6.f && reserve[1] >= 0.f && reserve[1] <= 1.2f &&
                std::abs(reserve[2]) <= 1.f);
        enabled = true;
    }
    float follow(Row<12> x) const {
        for (float& v : x)
            v = std::clamp(v, -2.5f, 2.5f);
        Row<24> a, b;
        for (size_t i = 0; i < a.size(); ++i)
            a[i] = silu(dot(focusInput[i], x) + focusBias[i]);
        for (size_t i = 0; i < b.size(); ++i)
            b[i] = silu(dot(focusLayer[i], a) + focusBias2[i]);
        return 1.05f * std::tanh(dot(focusOutput, b) + responseBias[0]);
    }
    Row<2> predict(const Row<12>& x) const {
        Row<24> hidden;
        for (size_t k = 0; k < hidden.size(); ++k)
            hidden[k] = silu(dot(input[k], x) + bias[k]);
        return {dot(output[0], hidden) + offset[0], dot(output[1], hidden) + offset[1]};
    }
};

struct Profile {
    int axisWindow, leadAttack, leadHold, window, taper;
    Controls coefficients;
    struct Axis {
        float gate, keep, mid, side, protect, decay, guard, phase, lift, original, focus, reserve, pin;
    } axis;
    struct Early {
        float amount, protect, late, bias;
    } early{};
    struct Balance {
        float level, shape, recover, ceiling;
    } balance;
    struct Smooth {
        float power, affinity;
    } smooth;
    struct Pulse {
        float body, hold, classic, boost;
    } pulse;
    struct Presence {
        float scale, keep, local, width, exponent;
    } lead;
    float limit, floor, leadFraction, headroom;
    Curve target, strength;
    Policy policy;
    Row<Window> hann;
    Band hz;
    std::array<Pair, Bins> pool, events;
    std::array<Pair, Bands> beat;
    std::array<Curve, Bins> analyze, correct;
    Row<Bins> ear;
    std::array<Band, Bands> spread, local, broad;
    Band region, contrast;
    bool adapted = false;
    NeuralMix mixer;
    Band support{};
    std::array<Band, 4> slopes{};
    std::array<Tone, Bands> tone;
    Row<5> hold;
    explicit Profile(Weights& w) {
        const int version = w.profileVersion();
        axisWindow = static_cast<int>(w.number());
        leadAttack = static_cast<int>(w.number());
        leadHold = static_cast<int>(w.number());
        window = static_cast<int>(w.number());
        taper = static_cast<int>(w.number());
        require(axisWindow > 0 && axisWindow <= 16 && leadAttack > 0 && leadAttack <= 10 && leadHold > 0 &&
                leadHold <= 35 - leadAttack && window >= 3 && window <= 300 && taper >= 0 && taper <= 100);
        auto num = [&]() {
            float v;
            w.vector(&v, 1);
            return v;
        };
        load(w, coefficients);
        axis = {num(), num(), num(), num(), num(), num(), num(), num(), num(), num(), num(), num(), num()};
        if (version >= 3) {
            early = {num(), num(), num(), num()};
            require(early.amount >= 0 && early.amount <= 4.7f && early.protect >= 0 && early.protect <= 1 &&
                    early.late >= 0 && early.late <= 1 && early.bias >= 0 && early.bias <= 1);
        }
        balance = {num(), num(), num(), num()};
        smooth = {num(), num()};
        pulse = {num(), num(), num(), num()};
        lead = {num(), num(), num(), num(), num()};
        limit = num();
        floor = num();
        leadFraction = version >= 2 ? num() : 0.f;
        require(leadFraction >= 0.f && leadFraction <= 1.f);
        load(w, target);
        load(w, strength);
        headroom = num();
        require(headroom > 0 && headroom <= 1 && pulse.hold >= 0 && pulse.hold <= 1 && limit > 0 &&
                floor >= 0 && smooth.affinity >= 0 && smooth.affinity < 1 && balance.ceiling > 0);
        policy.read(w);
        load(w, hann);
        load(w, hz);
        for (auto& item : pool)
            item.read(w, Bands);
        for (auto& item : events)
            item.read(w, Pulses);
        for (auto& item : beat)
            item.read(w, Pulses);
        load(w, analyze);
        load(w, correct);
        load(w, ear);
        load(w, spread);
        load(w, region);
        load(w, local);
        load(w, broad);
        load(w, contrast);
        adapted = version >= 4;
        if (adapted) {
            load(w, support);
            load(w, slopes);
            for (float amount : support)
                require(amount >= 0 && amount <= 1);
            for (const auto& row : slopes)
                for (float dv : row)
                    require(std::abs(dv) <= .540001f);
        }
        if (version == 8)
            mixer.read(w);
        for (int k = 0; k < Bands; k++)
            tone[k].init(hz[k], axis.focus);
        const int lag[] = {1, 2, 4, 6, 8};
        for (int k = 0; k < 5; k++)
            hold[k] = std::pow(pulse.hold, lag[k] / 3.f);
    }
};

template <class T> struct History {
    std::vector<T> rows;
    int end;
    History(int size, int length) : rows(size), end(length - 1) {}
    T& operator[](int i) { return rows[std::clamp(i, 0, end) % rows.size()]; }
    const T& operator[](int i) const { return rows[std::clamp(i, 0, end) % rows.size()]; }
    template <size_t size> Row<size> average(int t, int radius, Row<size> T::* key) const {
        Row<size> result{};
        for (int j = t - radius; j <= t + radius; j++) {
            const auto& src = (*this)[j].*key;
            for (size_t k = 0; k < size; k++)
                result[k] += src[k];
        }
        for (float& v : result)
            v /= 2 * radius + 1;
        return result;
    }
    template <class Real> Real mean(int t, int radius, Real T::* key) const {
        Real total = 0;
        for (int j = t - radius; j <= t + radius; j++)
            total += (*this)[j].*key;
        return total / (2 * radius + 1);
    }
};
} // namespace local6
