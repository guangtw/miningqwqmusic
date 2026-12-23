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


def check_symmetry():
    rng = np.random.default_rng(712)
    t = np.arange(3 * RATE + 137) / RATE
    x = .08 * rng.normal(size=(len(t), 2)) + .23 * np.sin(2 * np.pi * 67 * t[:, None])
    x[RATE // 3] = [2, -.8]
    y = render(x)
    step = 2**-23
    np.testing.assert_allclose(render(x[:, ::-1]), y[:, ::-1], rtol=0, atol=step)
    np.testing.assert_allclose(render(-x), -y, rtol=0, atol=step)
    for pan in [0, .13, .45, .95, 1, -1, -.41]:
        # A point source at stable pan must stay put across a level jump,
        # even for bins where the correlation denominator is very small.
        out = render(x[:, :1] * [1, pan])
        np.testing.assert_allclose(out[:, 1], pan * out[:, 0], rtol=0, atol=2 * step)
        if pan in (0, 1, -1):
            np.testing.assert_array_equal(out[:, 1], pan * out[:, 0])
    print("Stereo swap, polarity, hard pan, mono, anti-phase and fixed pan passed")


def check_entrances():
    # An active left channel must not defeat pre-echo protection on the right.
    t = np.arange(4 * RATE) / RATE
    x = np.zeros((len(t), 2))
    x[:, 0] = sum(.064 * np.sin(2 * np.pi * f * t) / np.sqrt(h)
                  for h, f in enumerate(range(192, 3200, 192), 1))
    hits = [22000 + i * 20041 for i in range(8)]
    rng = np.random.default_rng(19204)
    for i, start in enumerate(hits):
        if i < 3:
            x[start, 1] = .78
        elif i < 5:
            x[start:start+345, 1] = .23 * rng.normal(size=345)
        else:
            u = t[:1345]
            x[start:start+1345, 1] = .5 * np.exp(-u * 120) * np.cos(2 * np.pi * (100 + 450 * np.exp(-u * 50)) * u)
    right = render(x)[:, 1]
    for start in hits:
        assert np.max(abs(right[start-1824:start])) <= 2**-23, "pre-echo on silent channel"
        assert np.max(abs(right[start:start+32])) > .08, "missing attack"
    print("Isolated attacks over a sustained opposite channel passed")


def check_settling():
    t = np.arange(7 * RATE) / RATE
    for hz in (230, 990, 2400, 4000, 10500):
        x = .12 * np.cos(2 * np.pi * hz * t)
        y = render(x[:, None] * [1, .6])
        # 500 ms windows contain whole periods. An earlier implementation
        # let an empty neighbor band slowly change a stable tone's level.
        levels = 10 * np.log10(np.mean(y[RATE:, 0].reshape(-1, RATE // 2)**2, axis=1))
        assert np.ptp(levels) < .07, (hz, levels)
    print("Steady notes within 0.07 dB after one second")


def check_malformed():
    for data in [b"\0" * 7, *(np.array([0, a], dtype="<f4").tobytes() for a in [np.nan, np.inf, -np.inf])]:
        r = subprocess.run([DIR / "stage", "1"], input=data, capture_output=True)
        assert r.returncode == 1 and not r.stdout, "corrupt float input accepted"
    print("Rejected partial frames and non-finite samples")


if __name__ == "__main__":
    check_malformed()
    check_image()
    check_body()
    check_symmetry()
    check_entrances()
    check_settling()
