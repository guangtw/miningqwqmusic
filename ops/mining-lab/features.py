"""Features equivalent to ops/mining-stream/VoiceMask.h, and known-source mixtures."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr
from scipy import fft, signal

FS = 48000
GROUPS = 320
N = 2048
WINDOW = signal.windows.hann(1920, sym=False)


def load_audio(path):
    x, rate = sf.read(str(path), dtype="float32", always_2d=True)
    if rate != FS:
        x = soxr.resample(x, rate, FS, quality="VHQ")
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    if x.shape[1] != 2 or not np.isfinite(x).all():
        raise ValueError(f"Expected finite mono/stereo samples in {path}")
    return x


def powers(x):
    # Start with the same zero history as VocalBlend. 40 ms, 10 ms hop.
    windowed = np.lib.stride_tricks.sliding_window_view(np.pad(x, (1440, 0)), 1920)[::480]
    spectrum = fft.rfft(windowed * WINDOW, n=N)[:, :960]
    p = abs(spectrum) ** 2
    return np.concatenate([p[:, :192], p[:, 192:].reshape(-1, 128, 6).sum(axis=2)], axis=1)


def features(mid, side):
    def log(p):
        return np.log2(np.float32(p + 1e-6)) * np.float32(0.125)

    def smooth(p):
        return signal.lfilter([0.043], [1.0, -0.957], p, axis=0)

    m, s = log(mid), log(side)
    hm, hs = log(smooth(mid)), log(smooth(side))
    sm, ss = [np.pad(v.cumsum(axis=1), ((0, 0), (1, 0))) for v in (mid, side)]
    total = log(sm[:, -1:] + ss[:, -1:] + 0.02)
    out = np.empty((*mid.shape, 64), dtype=np.float32)
    k = np.arange(GROUPS)
    out[:, :, 0] = k / 160 - 1
    out[:, :, 1] = np.log2(k + 1) * 0.25 - 1
    for i, value in enumerate((m - total, s - total, m - s, hm - hs, m - hm, s - hs), 2):
        out[:, :, i] = value
    for i, radius in ((8, 2), (11, 8)):
        lo, hi = (k - radius).clip(min=0), (k + radius + 1).clip(max=GROUPS)
        pm, ps = [log((p[:, hi] - p[:, lo]) / (hi - lo)) for p in (sm, ss)]
        out[:, :, i] = m - pm
        out[:, :, i + 1] = s - ps
        out[:, :, i + 2] = pm - ps
    out[:, :, 14] = (m - s)[:, (k + 1) // 2]
    out[:, :, 15] = (m - s)[:, np.minimum(2 * k, GROUPS - 1)]
    edges = [0, 6, 14, 26, 48, 88, 160, 224, 320]
    for i, (lo, hi) in enumerate(zip(edges, edges[1:])):
        u, v = sm[:, hi] - sm[:, lo], ss[:, hi] - ss[:, lo]
        out[:, :, 16 + 2 * i] = (log(u + v) - total[:, 0])[:, None]
        out[:, :, 17 + 2 * i] = (log(u) - log(v))[:, None]

    # Spectral dynamics. A singer tends to hold harmonics across several
    # windows. A snare excites many bins abruptly; a long bass note also
    # has sharply defined partials, but a different broadband context.
    def trace(x, rate):
        return signal.lfilter([rate], [1.0, -(1.0 - rate)], x, axis=0)

    slow_m, slow_s = trace(mid, 0.016), trace(side, 0.016)
    fast_m, fast_s = trace(mid, 0.25), trace(side, 0.25)
    fm, fs, lm, ls = [log(x) for x in (fast_m, fast_s, slow_m, slow_s)]
    out[:, :, 32] = fm - lm
    out[:, :, 33] = fs - ls
    out[:, :, 34] = fm - fs
    out[:, :, 35] = (m - fm) - (s - fs)

    def contextual(p):
        sums = np.pad(p.cumsum(axis=1), ((0, 0), (1, 0)))
        lo, hi = (k - 4).clip(min=0), (k + 5).clip(max=GROUPS)
        return log((sums[:, hi] - sums[:, lo]) / (hi - lo))

    out[:, :, 36] = fm - contextual(fast_m)
    out[:, :, 37] = lm - contextual(slow_m)
    out[:, :, 38] = fs - contextual(fast_s)
    out[:, :, 39] = ls - contextual(slow_s)
    # Local magnitude pattern one octave below and above on the linear grid.
    for i, rel in enumerate(((k + 1) // 2, np.minimum(k * 2, GROUPS - 1))):
        out[:, :, 40 + 2 * i] = out[:, rel, 8]
        out[:, :, 41 + 2 * i] = out[:, rel, 36]
    # Concentration and crest in a likely fundamental and partial range.
    for i, (lo, hi) in enumerate(((4, 25), (25, 160))):
        p = mid[:, lo:hi]
        out[:, :, 44 + 2 * i] = (log(p.max(1)) - log(p.mean(1)))[:, None]
        out[:, :, 45 + 2 * i] = (log(p.mean(1)) - log(slow_m[:, lo:hi].mean(1)))[:, None]
    # Soft harmonic comb across 96 candidate fundamental frequencies.
    # Retain uncertainty: no hard pitch decision or single-speaker assumption.
    f0 = 80 * np.exp2(np.arange(96) / 28)
    cos = np.cos(2 * np.pi * FS / N * np.arange(192)[:, None] / f0[None, :])
    low, high = 4, 160
    amps = np.sqrt(mid[:, low:high])
    carrier = amps @ cos[low:high] / (amps.sum(1, keepdims=True) + 0.001)
    peak = carrier.max(1, keepdims=True)
    prob = np.exp((carrier - peak) * 24.0)
    prob /= prob.sum(axis=1, keepdims=True)
    out[:, :, 48] = peak
    out[:, :, 49] = trace(peak, 0.083)
    out[:, :, 50] = np.sum(prob**2, axis=1, keepdims=True)
    out[:, :, 51] = (prob @ (np.arange(96) / 48.0 - 1.0))[:, None]
    membership = prob @ cos.T
    out[:, :192, 52] = membership
    out[:, :192, 53] = trace(membership, 0.22)
    out[:, 192:, 52:54] = 0.0
    # Texture and relative variation of harmonics, with and without
    # off-center content. Scale log features as in the base bank.
    for i, (lo, hi) in enumerate(((4, 32), (32, 160))):
        for j, x in enumerate((mid, side)):
            p = x[:, lo:hi]
            mean = p.mean(1)
            out[:, :, 54 + 2 * i + j] = (log(mean) - log(np.sqrt(p).mean(1) ** 2))[:, None]
            base = fast_m[:, lo:hi] if j == 0 else fast_s[:, lo:hi]
            delta = np.sqrt(p) - np.sqrt(base)
            out[:, :, 58 + 2 * i + j] = (log((delta**2).mean(1)) - log(mean))[:, None]
    upper = mid[:, 32:160]
    total = (mid + side)[:, 4:160]
    out[:, :, 62] = (log(upper[:, :64].max(1)) - log(upper[:, 64:].max(1)))[:, None]
    out[:, :, 63] = (log(total.sum(1)) - log(trace(total.sum(1), 0.083)))[:, None]
    return out


def crop(x, length, rng):
    if len(x) >= length:
        start = int(rng.integers(0, len(x) - length + 1))
        return x[start : start + length].copy()
    start = int(rng.integers(0, length - len(x) + 1))
    return np.pad(x, ((start, length - len(x) - start), (0, 0)))


@lru_cache(maxsize=12)
def cached(path):
    return load_audio(path)


def rms(x):
    return np.sqrt(np.mean(x.astype("d") ** 2))


def fixture(bg_path: Path, voice_path: Path, seed: int, seconds=4):
    """Independent crops, level, LF cut, stereo spread, pan, room and timbre."""
    rng = np.random.default_rng(seed)
    n = int(seconds * FS)
    v = crop(cached(voice_path), n, rng)
    b = crop(cached(bg_path), n, rng)
    # Vary the original stereo width without inventing a fixed relationship.
    width = rng.choice([0.0, 0.32, 0.65, 0.91, 1.0, 1.0, 1.2, 1.5])
    b = b.mean(axis=1, keepdims=True) * (1 - width) + width * b
    pan = rng.triangular(-0.25, 0.0, 0.25) if rng.random() < 0.42 else 0.0
    v = v * np.sqrt([1 + pan, 1 - pan])
    low = rng.uniform(55, 140)
    v = signal.sosfilt(signal.butter(2, low, btype="highpass", fs=FS, output="sos"), v, axis=0)
    if rng.random() < 0.72:
        # Synthetic early returns and a short decaying tail on both channels.
        t = np.arange(int(0.22 * FS)) / FS
        ir = rng.normal(size=(len(t), 2)) * (np.exp(-t / rng.uniform(0.028, 0.084)) * (t > 0.010))[:, None]
        ir = signal.sosfilt(signal.butter(2, 5700, fs=FS, output="sos"), ir, axis=0)
        ir /= np.linalg.norm(ir, axis=0)
        v += rng.uniform(0.04, 0.3) * signal.fftconvolve(v, ir, axes=0)[:n]
    ratio = 10 ** (rng.uniform(-12, 6) / 20)
    if rng.random() < 0.21:
        ratio = 0.0
    b *= 1 / max(1e-4, rms(b))
    v *= ratio / max(1e-4, rms(v))
    common = 10 ** (rng.uniform(-31, -11) / 20) / max(0.01, rms(b + v))
    common = min(common, 1.14 / max(1e-4, abs(b + v).max()))
    return (b * common).astype("f"), (v * common).astype("f")


def balanced_fixture(bed_path, voice_path, seed, mode):
    # A centered vocal alone is not equivalent to a mono recording. Include
    # mono music beds, soloists and center-collapsed duets in addition to stereo.
    b, v = fixture(bed_path, voice_path, seed)
    if mode == "mix":
        return b, v
    if not np.any(v) and mode != "background":
        for i in range(1, 8):
            b, v = fixture(bed_path, voice_path, seed + 10000 * i)
            if np.any(v):
                break

    def mono(x):
        return np.repeat(x.mean(1, keepdims=True), 2, axis=1)

    if mode == "solo":
        return np.zeros_like(b), v if seed % 3 else mono(v)
    if mode == "mono":
        return mono(b), mono(v)
    if mode == "background":
        return mono(b) if seed % 2 else b, np.zeros_like(v)
    raise ValueError(mode)


def labeled(bed, voice):
    x = (bed + voice).astype("d")
    mid = powers((x[:, 0] + x[:, 1]) * 0.5)
    side = powers((x[:, 0] - x[:, 1]) * 0.5)
    voice_mid = powers(voice.astype("d").mean(axis=1))
    bed_mid = powers(bed.astype("d").mean(axis=1))
    target = voice_mid / (voice_mid + bed_mid + 1e-6)
    weight = np.sqrt(mid)
    weight[:, :5] *= 0.08
    weight[:, 192:] *= 0.4
    weight[mid < 1e-7] = 0
    return features(mid, side), target, weight
