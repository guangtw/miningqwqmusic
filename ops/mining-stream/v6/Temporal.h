#pragma once
#include "Analysis.h"

namespace local6 {
// Dense matrices are serialized in training order. Transpose once at load
// time to vectorize across outputs without changing the reduction order.
template <int In, int Out> struct MixLinear {
    static_assert(Out % 8 == 0);
    std::array<Row<Out>, In> matrix;
    Row<Out> bias;
    void read(Weights& source) {
        for (int k = 0; k < Out; ++k) {
            Row<In> row;
            load(source, row);
            for (int j = 0; j < In; ++j)
                matrix[j][k] = row[j];
        }
        load(source, bias);
    }
    Row<Out> operator()(const Row<In>& x) const {
        Row<Out> y;
        for (int base = 0; base < Out; base += 32) {
            int count = std::min(32, Out - base) / 8;
            __m256 a[4];
            for (int i = 0; i < count; ++i)
                a[i] = _mm256_loadu_ps(&bias[base + 8 * i]);
            for (int j = 0; j < In; ++j) {
                const auto value = _mm256_set1_ps(x[j]);
                for (int i = 0; i < count; ++i)
                    a[i] = _mm256_fmadd_ps(value, _mm256_loadu_ps(&matrix[j][base + 8 * i]), a[i]);
            }
            for (int i = 0; i < count; ++i)
                _mm256_storeu_ps(&y[base + 8 * i], a[i]);
        }
        return y;
    }
};

// Multi-scale gated temporal network. Every layer has bounded context, an
// independent endpoint clamp, and one update per frame. No state survives
// between streams. It only changes spectral gains in the existing synthesis.
class Temporal {
    using State = Row<64>;
    static void normalize(State& y) {
        const float inv = 1.f / std::sqrt(dot(y, y) / 64.f + .15f);
        for (float& s : y)
            s *= inv;
    }
    struct Layer {
        MixLinear<192, 128> filter;
        MixLinear<64, 64> project;
        void read(Weights& w) {
            filter.read(w);
            project.read(w);
        }
        State process(const History<State>& input, int t, int radius) const {
            Row<192> windows{};
            for (int part = 0; part < 3; ++part) {
                float* out = windows.data() + part * 64;
                int middle = t + (part - 1) * 2 * radius;
                for (int j = middle - radius; j <= middle + radius; ++j) {
                    const auto& h = input[j];
                    for (int k = 0; k < 64; ++k)
                        out[k] += h[k];
                }
                for (int k = 0; k < 64; ++k)
                    out[k] /= 2 * radius + 1;
            }
            auto pair = filter(windows);
            State gated;
            for (int k = 0; k < 64; ++k)
                gated[k] = silu(pair[k]) * sigmoid(pair[64 + k]);
            State y = project(gated);
            for (int k = 0; k < 64; ++k)
                y[k] += input[t][k];
            normalize(y);
            return y;
        }
    };
    MixLinear<224, 64> encode;
    std::array<Layer, 3> layers;
    MixLinear<64, 4 * Bands> decode;
    // Each layer consumes [t-3r, t+3r], inclusive.
    History<State> first, second, third;

  public:
    static constexpr int lag = 3 * (1 + 5 + 19);
    Temporal(Weights& source, const Profile& c, int length)
        : first(7, length), second(31, length), third(115, length) {
        // Two frames are needed for gain smoothing after the decoder.
        require(c.window + c.taper >= lag + 2);
        source.tag("MQTIME01");
        encode.read(source);
        for (auto& layer : layers)
            layer.read(source);
        decode.read(source);
    }
    void advance(int t, History<Spectra>& spectra) {
        if (t >= 0 && t <= first.end) {
            auto h = encode(spectra[t].patch);
            activate(h.data(), h.data(), nullptr, h.size());
            normalize(h);
            first[t] = h;
        }
        t -= 3;
        if (t >= 0 && t <= second.end)
            second[t] = layers[0].process(first, t, 1);
        t -= 15;
        if (t >= 0 && t <= third.end)
            third[t] = layers[1].process(second, t, 5);
        t -= 57;
        if (t >= 0 && t <= spectra.end) {
            auto correction = decode(layers[2].process(third, t, 19));
            auto& z = spectra[t];
            for (int k = 0; k < Bands; ++k) {
                const float* q = &correction[4 * k];
                float mid = std::tanh(z.mixMid[k] + q[0] + z.voiceDelta[k] * q[1]);
                float side = std::tanh(z.mixSide[k] + q[2] + z.sideDelta[k] * q[3]);
                z.mixMid[k] = 1.6f * mid;
                z.mixSide[k] = z.mixMid[k] + 1.35f * side * z.mixGate[k];
            }
        }
    }
};

// A symmetric stereo mapping learned from direct ear responses. Only the
// side signal can be steered. Swapping L/R negates both cross terms and
// leaves every feature, and hence the learned transfer, unchanged.
class Direction {
    MixLinear<8, 24> input;
    MixLinear<24, 24> hidden;
    std::array<Row<24>, 2> output;
    Row<2> bias;

  public:
    explicit Direction(Weights& source) {
        source.tag("MQEAR001");
        input.read(source);
        hidden.read(source);
        load(source, output);
        load(source, bias);
    }
    void estimate(const Frame& x, Spectra& z) const {
        for (int k = 0; k < Bands; ++k) {
            const float total = x.total[k] + 1.e-7f;
            const float s = x.ps[k] / total;
            const float a = 2.f * x.cr[k] / total, b = 2.f * x.ci[k] / total;
            const float p = 2.f * k / (Bands - 1) - 1.f, diff = x.diff[k];
            auto h = input({s, std::abs(a), a * b, std::abs(b), diff, p, sq(p), sq(a)});
            activate(h.data(), h.data(), nullptr, h.size());
            h = hidden(h);
            activate(h.data(), h.data(), nullptr, h.size());
            float gate = ramp(std::abs(a), .018f, .18f) * (1.f - ramp(s, .45f, .78f));
            gate *= (1.f - .40f * diff) * (1.f - .78f * x.v[k]);
            float edge = 1.f - sq(p) * sq(p) * sq(p);
            z.earLevel[k] = 1.68f * gate * std::tanh(dot(output[0], h) + bias[0]);
            z.earPhase[k] = .74f * gate * edge * std::tanh(dot(output[1], h) + bias[1]);
        }
    }
};
} // namespace local6
