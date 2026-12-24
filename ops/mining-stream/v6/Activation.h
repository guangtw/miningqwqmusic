#pragma once
#include <cmath>
#include <cstddef>
#include <immintrin.h>

namespace local6 {
inline float sigmoid(float x) {
    return 1.f / (1.f + std::exp(-x));
}
inline float silu(float x) {
    return x * sigmoid(x);
}

// exp(-x) by splitting -x = k log(2) + r, |r| <= log(2)/2.
// The polynomial is evaluated only on that small remainder. This is used
// on network activations, never on the audio path, dB curves or limiter.
inline __m256 vectorSilu(__m256 x) {
    const auto limit = _mm256_set1_ps(86.f);
    const auto zero = _mm256_setzero_ps();
    const auto one = _mm256_set1_ps(1.f);
    auto y = _mm256_sub_ps(zero, x);
    y = _mm256_max_ps(_mm256_sub_ps(zero, limit), _mm256_min_ps(limit, y));
    auto n = _mm256_round_ps(_mm256_mul_ps(y, _mm256_set1_ps(1.4426950408889634f)),
                             _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC);
    auto r = _mm256_fnmadd_ps(n, _mm256_set1_ps(0.693145751953125f), y);
    r = _mm256_fnmadd_ps(n, _mm256_set1_ps(1.4286068203094172e-6f), r);
    auto p = _mm256_fmadd_ps(r, _mm256_set1_ps(1.f / 5040), _mm256_set1_ps(1.f / 720));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.f / 120));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.f / 24));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.f / 6));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(0.5f));
    p = _mm256_fmadd_ps(p, r, one);
    p = _mm256_fmadd_ps(p, r, one);
    auto scale = _mm256_slli_epi32(_mm256_add_epi32(_mm256_cvttps_epi32(n), _mm256_set1_epi32(127)), 23);
    auto denom = _mm256_fmadd_ps(p, _mm256_castsi256_ps(scale), one);
    auto output = _mm256_mul_ps(x, _mm256_div_ps(one, denom));
    return _mm256_andnot_ps(_mm256_cmp_ps(x, _mm256_sub_ps(zero, limit), _CMP_LT_OQ), output);
}

inline void activate(float* dst, const float* a, const float* b, size_t size) {
    size_t i = 0;
#ifndef LAB6_SCALAR_SILU
    for (; i + 8 <= size; i += 8) {
        auto v = _mm256_loadu_ps(a + i);
        if (b)
            v = _mm256_add_ps(v, _mm256_loadu_ps(b + i));
        _mm256_storeu_ps(dst + i, vectorSilu(v));
    }
#endif
    for (; i < size; ++i)
        dst[i] = silu(b ? a[i] + b[i] : a[i]);
}
} // namespace local6
