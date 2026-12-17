#pragma once

#include "VoiceWeights.h"
#include <algorithm>
#include <array>
#include <cmath>

namespace mining {
// A ratio mask for the existing center spectrum. Raw phase and the original
// signal are retained. The small network sees no song IDs or future frames.
class VoiceMask {
  public:
    static constexpr int groups = 320;
    using Power = std::array<double, groups>;
    static int group(int k) { return k < 192 ? k : 192 + (k - 192) / 6; }

  private:
    using Context = std::array<float, groups>;
    Power historyM_{}, historyS_{};

    template <size_t N, size_t M>
    static std::array<float, M> dense(const std::array<float, N> &in, const float (&w)[N][M],
                                      const float (&bias)[M]) {
        std::array<float, M> a;
        std::copy_n(bias, M, a.begin());
        for (size_t i = 0; i < N; ++i)
            for (size_t j = 0; j < M; ++j)
                a[j] += in[i] * w[i][j];
        for (auto &x : a)
            x = std::max(x, 0.f);
        return a;
    }

    static float logPower(double x) { return std::log2(float(x + 1e-6)) * .125f; }

  public:
    Power infer(const Power &mid, const Power &side) {
        using namespace voice;
        Context m{}, s{};
        double sumM[groups + 1]{}, sumS[groups + 1]{};
        for (int k = 0; k < groups; ++k) {
            historyM_[k] += .043 * (mid[k] - historyM_[k]);
            historyS_[k] += .043 * (side[k] - historyS_[k]);
            m[k] = logPower(mid[k]);
            s[k] = logPower(side[k]);
            sumM[k + 1] = sumM[k] + mid[k];
            sumS[k + 1] = sumS[k] + side[k];
        }
        const float total = logPower(sumM[groups] + sumS[groups] + .02);
        // 16 local features followed by eight pairs of broadband
        // spectral shape and center/side balance.
        std::array<float, 32> f{};
        constexpr int edges[] = {0, 6, 14, 26, 48, 88, 160, 224, 320};
        for (int b = 0; b < 8; ++b) {
            const double a = sumM[edges[b + 1]] - sumM[edges[b]];
            const double z = sumS[edges[b + 1]] - sumS[edges[b]];
            f[16 + 2 * b] = logPower(a + z) - total;
            f[17 + 2 * b] = logPower(a) - logPower(z);
        }
        Power mask{};
        for (int k = 0; k < groups; ++k) {
            if (mid[k] < 1e-7)
                continue;
            const float a = logPower(historyM_[k]), b = logPower(historyS_[k]);
            f[0] = k / 160.f - 1;
            f[1] = std::log2(float(k + 1)) * .25f - 1;
            f[2] = m[k] - total;
            f[3] = s[k] - total;
            f[4] = m[k] - s[k];
            f[5] = a - b;
            f[6] = m[k] - a;
            f[7] = s[k] - b;
            int n = 8;
            for (int radius : {2, 8}) {
                const int lo = std::max(k - radius, 0), hi = std::min(k + radius + 1, groups);
                const float pm = logPower((sumM[hi] - sumM[lo]) / (hi - lo));
                const float ps = logPower((sumS[hi] - sumS[lo]) / (hi - lo));
                f[n++] = m[k] - pm;
                f[n++] = s[k] - ps;
                f[n++] = pm - ps;
            }
            for (int j : {(k + 1) / 2, std::min(2 * k, groups - 1)})
                f[n++] = m[j] - s[j];
            const auto hidden = dense(dense(f, weights0, bias0), weights1, bias1);
            float logit = bias2[0];
            for (size_t j = 0; j < hidden.size(); ++j)
                logit += hidden[j] * weights2[j][0];
            mask[k] = 1. / (1. + std::exp(-std::clamp(logit, -16.f, 16.f)));
        }
        return mask;
    }
};
} // namespace mining
