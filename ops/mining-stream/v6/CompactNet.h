#pragma once
#include "Weights.h"
#include "Activation.h"
#include <algorithm>
#include <array>
#include <immintrin.h>

namespace local6 {

class CompactNet {
    enum Op { Input, Conv, Residual, Flatten, Expand, Add, Up };
    struct Node {
        Op op;
        int nf, channels, a, b;
        Values result;
        int time = 1, taps = 1, step = 1, dilation = 1, cursor = 0;
        bool nonlinear = false;
        Values weights, bias, ring;
        size_t offset = 0;
        int delay = 0;
        size_t position = 0;
        Values bypass;

        Node(Op code, int rows, int out, int src, int skip)
            : op(code), nf(rows), channels(out), a(src), b(skip), result(rows * out) {}

        void dot(const Node& src) {
            // Frequencies are contiguous rows. One row has all its channels
            // together. Keep only the temporal input history of this layer.
            int n = src.channels, slots = (time - 1) * dilation + 1;
            int padded = (src.nf + taps - 1) * n, stride = step * n;
            std::memcpy(ring.data() + cursor * padded + (taps / 2) * n, src.result.data(),
                        src.result.size() * 4);
            const float* x[3];
            for (int t = 0; t < time; t++)
                x[t] = ring.data() + ((cursor + slots - (time - 1 - t) * dilation) % slots) * padded;
            if (++cursor == slots)
                cursor = 0;
            int size = n * taps;
            for (int c = 0; c < channels; c += 16) {
                const float* start = weights.data() + offset + c * time * size;
                int count = std::min(16, channels - c);
                const __m256 lo = _mm256_loadu_ps(bias.data() + c);
                const __m256 hi = _mm256_loadu_ps(bias.data() + c + 8);
                auto store = [&](int row, __m256 p, __m256 q) {
                    float* dest = result.data() + row * channels + c;
                    if (count == 16) {
                        _mm256_storeu_ps(dest, p);
                        _mm256_storeu_ps(dest + 8, q);
                    } else if (count == 8) {
                        _mm256_storeu_ps(dest, p);
                    } else {
                        alignas(32) float temp[16];
                        _mm256_store_ps(temp, p);
                        _mm256_store_ps(temp + 8, q);
                        std::memcpy(dest, temp, count * 4);
                    }
                };
                if (nf == 1) {
                    // Dense layers in the per-frame global path.
                    __m256 p = lo, q = hi, r = _mm256_setzero_ps(), s = r;
                    for (int i = 0; i < size; i += 2) {
                        __m256 sample = _mm256_set1_ps(x[0][i]);
                        __m256 next = _mm256_set1_ps(x[0][i + 1]);
                        p = _mm256_fmadd_ps(sample, _mm256_loadu_ps(start + 16 * i), p);
                        q = _mm256_fmadd_ps(sample, _mm256_loadu_ps(start + 16 * i + 8), q);
                        r = _mm256_fmadd_ps(next, _mm256_loadu_ps(start + 16 * i + 16), r);
                        s = _mm256_fmadd_ps(next, _mm256_loadu_ps(start + 16 * i + 24), s);
                    }
                    store(0, _mm256_add_ps(p, r), _mm256_add_ps(q, s));
                    continue;
                }
                // Five frequencies share each 16-weight load. The padding at
                // either end of every stored frame is permanently zero.
                constexpr int tile = 5;
                for (int j = 0; j < nf; j += tile) {
                    __m256 a0 = lo, a1 = hi, b0 = lo, b1 = hi, c0 = lo, c1 = hi, d0 = lo, d1 = hi;
                    __m256 e0 = lo, e1 = hi;
                    const float* w = start;
                    for (int t = 0; t < time; t++) {
                        const float* u = x[t] + stride * j;
                        for (int i = 0; i < size; i++, w += 16) {
                            __m256 v0 = _mm256_loadu_ps(w), v1 = _mm256_loadu_ps(w + 8);
                            __m256 z = _mm256_set1_ps(u[i]);
                            a0 = _mm256_fmadd_ps(z, v0, a0);
                            a1 = _mm256_fmadd_ps(z, v1, a1);
                            z = _mm256_set1_ps(u[i + stride]);
                            b0 = _mm256_fmadd_ps(z, v0, b0);
                            b1 = _mm256_fmadd_ps(z, v1, b1);
                            z = _mm256_set1_ps(u[i + 2 * stride]);
                            c0 = _mm256_fmadd_ps(z, v0, c0);
                            c1 = _mm256_fmadd_ps(z, v1, c1);
                            z = _mm256_set1_ps(u[i + 3 * stride]);
                            d0 = _mm256_fmadd_ps(z, v0, d0);
                            d1 = _mm256_fmadd_ps(z, v1, d1);
                            z = _mm256_set1_ps(u[i + 4 * stride]);
                            e0 = _mm256_fmadd_ps(z, v0, e0);
                            e1 = _mm256_fmadd_ps(z, v1, e1);
                        }
                    }
                    store(j, a0, a1);
                    store(j + 1, b0, b1);
                    store(j + 2, c0, c1);
                    store(j + 3, d0, d1);
                    store(j + 4, e0, e1);
                }
            }
            if (nonlinear)
                activate(result.data(), result.data(), nullptr, result.size());
        }

        void forward(const Node& left, const Node& right) {
            const auto& u = left.result;
            const float* v = bypass.empty() ? right.result.data() : bypass.data() + position;
            switch (op) {
            case Input:
                break;
            case Conv:
                dot(left);
                break;
            case Residual:
                activate(result.data(), u.data(), v, u.size());
                break;
            case Add:
                for (size_t i = 0; i < u.size(); i++)
                    result[i] = u[i] + v[i];
                break;
            case Flatten:
                for (int k = 0; k < 8; k++)
                    for (int j = 0; j < 20; j++)
                        result[20 * k + j] = u[8 * j + k];
                break;
            case Expand:
                for (int k = 0; k < 8; k++)
                    for (int j = 0; j < 20; j++)
                        result[8 * j + k] = u[20 * k + j];
                break;
            case Up:
                for (int j = 0; j < nf; j++) {
                    auto* dest = result.data() + channels * j;
                    std::memcpy(dest, v + j * right.channels, right.channels * 4);
                    for (int k = 0; k < right.channels; k++)
                        dest[right.channels + k] = u[(j / 2) * channels + 2 * k + (j & 1)];
                }
                break;
            }
            if (!bypass.empty()) {
                auto count = right.result.size();
                std::memcpy(bypass.data() + position, right.result.data(), 4 * count);
                position = (position + count) % bypass.size();
            }
        }
    };

    std::vector<Node> nodes;
    int add(Op op, int rows, int out, int src = 0, int skip = 0) {
        nodes.emplace_back(op, rows, out, src, skip);
        auto& next = nodes.back();
        next.delay = nodes[src].delay;
        if (op == Add || op == Up || op == Residual) {
            require(next.delay >= nodes[skip].delay);
            next.bypass.resize((next.delay - nodes[skip].delay) * nodes[skip].result.size());
        }
        return static_cast<int>(nodes.size()) - 1;
    }
    int conv(Weights& f, int src, int out, int kt, int kf, int stride = 1, int dilation = 1,
             bool act = true) {
        int in = nodes[src].channels;
        int rows = nodes[src].nf;
        f.check(in);
        f.check(out);
        f.check(kt);
        f.check(kf);
        f.check(stride);
        f.check(dilation);
        int index = add(Conv, rows / stride, out, src);
        auto& layer = nodes[index];
        layer.nonlinear = act;
        layer.step = stride;
        layer.time = kt;
        layer.taps = kf;
        layer.dilation = dilation;
        if (future)
            layer.delay += kt / 2 * dilation;
        require((rows == 1 && in % 2 == 0 && kt == 1 && kf == 1) ||
                (layer.nf % 20 == 0 && rows % stride == 0));
        int pad = (out + 15) / 16 * 16;
        f.array(layer.bias, pad);
        // One 64-byte weight block per input channel. No split AVX loads.
        const size_t count = pad * kt * kf * in;
        layer.weights.resize(count + 15);
        layer.offset = (64 - reinterpret_cast<uintptr_t>(layer.weights.data()) % 64) % 64 / sizeof(float);
        f.vector(layer.weights.data() + layer.offset, count);
        layer.ring.resize((1 + (kt - 1) * dilation) * (rows + kf - 1) * in);
        return index;
    }
    int residual(Weights& f, int src, int dilation = 1) {
        int c = nodes[src].channels;
        int x = conv(f, src, c, 3, 3, 1, dilation);
        x = conv(f, x, c, 1, 3, 1, 1, false);
        return add(Residual, nodes[src].nf, c, x, src);
    }
    int summary(Weights& f, int src) {
        int c = nodes[src].channels;
        int x = conv(f, src, 8, 1, 1);
        x = add(Flatten, 1, 160, x);
        x = conv(f, x, 96, 1, 1);
        x = conv(f, x, 160, 1, 1, 1, 1, false);
        x = add(Expand, 20, 8, x);
        x = conv(f, x, c, 1, 1, 1, 1, false);
        return add(Add, 20, c, x, src);
    }
    int up(Weights& f, int src, int skip) {
        int c = nodes[skip].channels;
        int x = conv(f, src, c * 2, 1, 3);
        x = add(Up, nodes[skip].nf, 2 * c, x, skip);
        x = conv(f, x, c, 1, 3);
        return residual(f, x);
    }

  public:
    int history = 0, future = 0;
    explicit CompactNet(Weights& f) {
        f.tag("MQCNET01");
        int w = static_cast<int>(f.number());
        int depth = static_cast<int>(f.number());
        require(w >= 4 && w <= 24 && depth >= 1 && depth <= 10);
        const int dilation[] = {1, 2, 4, 8, 16, 32, 1, 2, 4, 8};
        history = 12;
        for (int i = 0; i < depth; i++)
            history += 2 * dilation[i];
        int left = static_cast<int>(f.number());
        require(left == history || left == history / 2);
        future = history - left;
        history = left;
        int input = add(Input, 80, 32);
        int early = conv(f, input, 2 * w, 1, 3);
        int local = residual(f, conv(f, early, 3 * w, 3, 5, 2));
        int x = residual(f, conv(f, local, 4 * w, 3, 5, 2));
        for (int i = 0; i < depth; i++) {
            x = residual(f, x, dilation[i]);
            if (i == 0 || i == depth - 1)
                x = summary(f, x);
        }
        x = up(f, x, local);
        x = up(f, x, early);
        conv(f, x, 4, 1, 1, 1, 1, false);
        require(nodes.back().delay == future);
    }
    // Feature layout here is [80 groups,8 channels,4 bins].
    float* input() { return nodes.front().result.data(); }
    // Symmetric convolutions delay their output by half the kernel support.
    // Align residuals and skips independently and zero the invalid boundary
    // *after each layer*. Padding only the network input would leak biases.
    const float* step(int frame, int length) {
        if (frame >= length)
            std::fill(nodes[0].result.begin(), nodes[0].result.end(), 0.f);
        for (size_t k = 1; k < nodes.size(); k++) {
            auto& n = nodes[k];
            n.forward(nodes[n.a], nodes[n.b]);
            int i = frame - n.delay;
            if (i < 0 || i >= length)
                std::fill(n.result.begin(), n.result.end(), 0.f);
        }
        return nodes.back().result.data();
    }
};
} // namespace local6
