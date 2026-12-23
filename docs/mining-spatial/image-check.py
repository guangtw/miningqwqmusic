"""Check stereo placement and low-mid balance. Requires NumPy and the built stage."""
import subprocess
import sys
from pathlib import Path

import numpy as np

RATE = 48000
DIR = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "ops/mining-stream"
PROBES = [340, 740, 1340, 2180, 3460, 5740]


def render(x):
    data = subprocess.check_output(
        [str(DIR.resolve() / "stage"), str(DIR / "kernels.bin"), str(len(x))],
        input=x.astype("<f4").tobytes(),
    )
    b = np.frombuffer(data, "u1").reshape(len(x), 2, 3).astype("i4")
    # Align the sign bit of little-endian PCM24 with bit 31.
    return ((b[:, :, 2] << 24) + (b[:, :, 1] << 16) + (b[:, :, 0] << 8)) / 2**31


def ild(x, start):
    z = np.fft.rfft(x[start * RATE:(start + 1) * RATE], axis=0)[PROBES]
    return 20 * np.log10(np.abs(z[:, 0] / z[:, 1]))


def check_image():
    t = np.arange(5 * RATE) / RATE
    bed = sum(.018 * np.sin(2 * np.pi * f * t) for f in PROBES)
    changes, errors = [], []
    for f0 in (200, 125, 231):
        # Use integer frequencies and whole seconds. No center harmonic
        # coincides with a probe. Measure well clear of the fades.
        assert all(f % f0 for f in PROBES)
        rng = np.random.default_rng(2)
        voice = sum(.069 / np.sqrt(k) * np.sin(2 * np.pi * (k * f0 * t + rng.random()))
                    for k in range(1, 22))
        voice *= np.clip(np.minimum(t - 2, 4.1 - t) * 30, 0, 1)
        for left, right in [(1, .5), (.5, 1), (1, .75), (.75, 1)]:
            x = bed[:, None] * [left, right] + voice[:, None]
            ref = 20 * np.log10(left / right)
            np.testing.assert_allclose([ild(x, 1), ild(x, 3)], ref, atol=1e-6)
            y = render(x)
            before, during = ild(y, 1), ild(y, 3)
            changes.extend(abs(during - before))
            errors.extend(abs(np.r_[before, during] - ref))
    for name, values in [("change", changes), ("error vs input", errors)]:
        median, p95, maximum = np.percentile(values, [50, 95, 100])
        print(f"ILD {name} in dB: median {median:.3f}, p95 {p95:.3f}, max {maximum:.3f}")
        assert median < .4 and maximum < 1., name


def check_body():
    # A constant output trim cannot satisfy this relative balance test.
    t = np.arange(2 * RATE) / RATE

    def level(hz):
        x = .1 * np.sin(2 * np.pi * hz * t)
        mid = render(np.column_stack((x, x)))[RATE:].mean(axis=1)
        return 20 * np.log10(abs(np.fft.rfft(mid)[hz]))

    balance = level(230) - level(2450)
    print(f"230 Hz relative to 2450 Hz: {balance:.3f} dB")
    assert .3 < balance < 1.5, "low-mid balance"


if __name__ == "__main__":
    check_image()
    check_body()
