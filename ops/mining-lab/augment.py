"""Additional, training-only perturbations: spectral tilt, backing width,
doubled voice, input filtering and rebalancing. Keep the two known sources.
"""

import numpy as np
import soxr
from scipy import signal

from features import FS, balanced_fixture, rms


def color(x, rng):
    if not np.any(x):
        return x
    # Broad peaking filters via the Audio EQ Cookbook.
    filters = []
    for center in (180, 1250, 6200):
        a = 10 ** (rng.uniform(-5.0, 5.0) / 40)
        w = 2 * np.pi * center * rng.uniform(0.65, 1.5) / FS
        alpha = np.sin(w) / (2 * rng.uniform(0.5, 1.15))
        b = -2 * np.cos(w)
        filters.append(
            np.array([1 + alpha * a, b, 1 - alpha * a, 1 + alpha / a, b, 1 - alpha / a]) / (1 + alpha / a)
        )
    x = signal.sosfilt(filters, x, axis=0)
    return x


def vary(bed, voice, seed, mode):
    b, v = balanced_fixture(bed, voice, seed, mode)
    g = np.random.default_rng(seed + 68271)
    # Half the fixtures receive only light augmentation. Keep these
    # branches independent of evaluation and deterministic across workers.
    light = seed % 4 < 2
    if g.random() < (0.22 if light else 0.12):
        return b, v

    # Level-preserving timbre changes, mild linked saturation of individual stems.
    def process(x):
        level = rms(x)
        if level < 1e-6:
            return x
        x = color(x, g)
        if g.random() < 0.35:
            x = np.tanh(x * g.uniform(0.08, 0.47) / max(1.0e-4, rms(x)))
        return x * (level / max(1.0e-5, rms(x)))

    b, v = process(b), process(v)
    if light:
        if g.random() < 0.28 and mode != "mono":
            amp = g.uniform(0.045, 0.38)
            for ch in range(2):
                delay = int(FS * g.uniform(0.011, 0.047))
                v[delay:, ch] += amp * v[:-delay, ch]
        if g.random() < 0.48:
            sos = signal.butter(4, g.uniform(8900, 19800), fs=FS, output="sos")
            b = signal.sosfilt(sos, b, axis=0)
            v = signal.sosfilt(sos, v, axis=0)
    else:
        level = rms(v)
        if level > 1e-6:
            if g.random() < 0.66:
                # Rate changes vary tessitura, formants and vibrato together.
                rate = g.integers(33800, 57600)
                v = soxr.resample(v, FS, rate, quality="HQ")
                if len(v) < len(b):
                    v = np.pad(v, ((0, len(b) - len(v)), (0, 0)))
                v = v[: len(b)]
            if g.random() < 0.62:
                # Dark, bright and telephone-filtered vocals, including sparse
                # mono or extremely wide reverberant tracks.
                low = g.choice([65, 80, 90, 120, 155, 245, 395])
                high = g.choice([2900, 4200, 5200, 7500, 10500, 12500, 16000, 19000])
                sos = signal.butter(4, (low, high), fs=FS, btype="band", output="sos")
                v = signal.sosfilt(sos, v, axis=0)
            if g.random() < 0.57:
                v = color(v, g)
            if g.random() < 0.5:
                env = signal.lfilter([0.002], [1.0, -0.998], np.mean(v * v, axis=1))
                rel = env / max(1.0e-8, np.mean(env))
                v *= np.maximum(0.15, rel[:, None]) ** -g.uniform(0.1, 0.42)
            if g.random() < 0.35 and mode != "mono":
                width = g.uniform(0.4, 2.4)
                v = v.mean(1, keepdims=True) * (1 - width) + v * width
            v *= level / max(1.0e-4, rms(v))
        if g.random() < 0.38 and mode != "mono":
            amp = g.uniform(0.05, 0.65)
            for ch in range(2):
                delay = int(FS * g.uniform(0.006, 0.068))
                v[delay:, ch] += amp * v[:-delay, ch]
        if g.random() < 0.25 and mode != "mono":
            b = b.mean(1, keepdims=True).repeat(2, axis=1)
        if g.random() < 0.5:
            sos = signal.butter(4, g.uniform(6700, 19900), fs=FS, output="sos")
            b = signal.sosfilt(sos, b, axis=0)
            v = signal.sosfilt(sos, v, axis=0)
    if g.random() < 0.35 and mode == "mix":
        # Make strong vocal lines less of a minority class.
        v *= 10 ** (g.uniform(1.0, 5.5) / 20)
    gain = min(1.0, 1.14 / max(1.0e-5, abs(b + v).max()))
    return np.float32(b * gain), np.float32(v * gain)
