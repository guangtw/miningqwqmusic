"""Stress a float-only peak detector and the complete processor with independent reconstructions."""

import argparse
import csv
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from scipy import signal

from bench import SR, db, get_jobs, read, render, truepeak
from build import FLAGS, LAB, STREAM

# ITU-R BS.1770-5 Annex 2, four phases interleaved, with the listed precision.
HALF = [
    14,
    -239,
    -155,
    -68,
    90,
    240,
    271,
    122,
    -161,
    -424,
    -477,
    -218,
    272,
    730,
    832,
    390,
    -487,
    -1364,
    -1641,
    -838,
    1125,
    3810,
    6388,
    7964,
]
SHORT = np.array(HALF + HALF[::-1]) / 8192
T = np.arange(-16 * 96, 16 * 96 + 1, dtype="d") / 16
LONG = np.sinc(T) * np.blackman(len(T))


def measures(y):
    def maximum(x):
        return float(2 * db(abs(x).max()))

    direct = maximum(y)
    return {
        "sample": direct,
        "soxr8": truepeak(y),
        "sinc16": maximum(signal.upfirdn(LONG, y, up=16, axis=0)),
        "annex4": max(direct, maximum(signal.upfirdn(SHORT, y, up=4, axis=0))),
    }


def cases(seed, count, length, time):
    t = np.arange(time) / SR
    frequencies = [
        1100,
        6000,
        8200,
        12000,
        16000,
        17015,
        19005,
        21000,
        22000,
        22500,
        22800,
        21117 if seed == 64384271 else 23000,
        23500,
        23800,
    ]
    for f in frequencies:
        yield f"tone-{f}", 1.85 * np.sin(2 * np.pi * (f * t[:, None] + [0.07, 0.125]))
    rng = np.random.default_rng(seed)
    for k in range(count):
        n = length or int(rng.integers(480, 5000))
        x = rng.normal(size=(n, 2))
        kind = k % 5
        if kind == 0:
            x = np.sign(x)
        elif kind == 1:
            x = signal.sosfilt(signal.butter(5, rng.uniform(1000, 21900), fs=SR, output="sos"), x, axis=0)
        elif kind == 2:
            x *= np.exp(-np.arange(n)[:, None] / rng.uniform(5, 250))
        elif kind == 3:
            x *= rng.uniform(size=x.shape) < 0.025
        else:
            x *= np.exp(-(n - np.arange(n))[:, None] / rng.uniform(5, 150))
        yield f"random-{kind}-{k}", x / abs(x).max() * rng.uniform(0.91, 3.5)


def guard(x, exe):
    buf = subprocess.check_output([exe], input=x.astype("<f4").tobytes())
    return np.frombuffer(buf, "<f4").reshape(x.shape)


def build_pair(tmp):
    # Force every reconstruction phase in the reference build. No files in
    # the live processor or audition binaries are overwritten.
    s = (STREAM / "PeakGuard.h").read_text()
    if s.count("if (margin *") != 1:
        raise ValueError("Update the exhaustive peak reference")
    (tmp / "PeakGuard.h").write_text(s.replace("if (margin *", "if (false && margin *"))
    for name, path in [("fast", STREAM), ("all", tmp)]:
        subprocess.run([*FLAGS, "-I", path, LAB / "probe-peak.cpp", "-o", tmp / name], check=True)


def parity(tmp, data):
    def signals():
        if data:
            for rec in get_jobs()[::12]:
                yield 0.85 * read(data / rec["file"])[: SR * 12]
        rng = np.random.default_rng(815)
        for gain in [0.004, 0.07, 0.19, 0.35, 1.8]:
            x = rng.normal(0, gain, (SR * 4, 2)).astype("f")
            x[::14501] = 1.4
            yield x

    count = 0
    for x in signals():
        np.testing.assert_array_equal(guard(x, tmp / "fast"), guard(x, tmp / "all"))
        count += x.size
    print("Exhaustive vs bounded guard, identical samples:", count, flush=True)


def test(args, tmp):
    build_pair(tmp)
    parity(tmp, args.data)
    args.out.parent.mkdir(exist_ok=True, parents=True)
    worst = {}
    with args.out.open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["chain", "seed", "case", "sample", "soxr8", "sinc16", "annex4"])
        for stage, seed, count, length, n in [
            ("guard", 83376, 150, 3000, 8192),
            ("guard", 805426, 1030, 3000, 13415),
            ("guard", 64384271, 1400, 1117, 13415),
            (args.program, 94618, 460, 0, 13415),
        ]:
            out = []
            for name, x in cases(seed, min(count, 10) if args.quick else count, length, n):
                y = guard(x, tmp / "fast") if stage == "guard" else render(x, stage)
                levels = measures(y)
                if not all(np.isfinite(list(levels.values()))):
                    raise ValueError(f"Bad peak on {stage}/{seed}/{name}")
                writer.writerow([stage, seed, name, *levels.values()])
                out.append(list(levels.values()))
            f.flush()
            worst[seed] = np.max(out)
            print(stage, seed, len(out), "cases, maxima", np.round(np.max(out, axis=0), 4), flush=True)
    if max(worst.values()) > -1:
        raise ValueError("True peak exceeded -1 dBTP on the stress set")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", type=Path, default=Path("results/peaks.csv"))
    p.add_argument("--data", type=Path, help="Optional corpus with dev music for guard parity")
    p.add_argument("--program", default="v5", choices=["v5", "candidate"])
    p.add_argument("--quick", action="store_true", help="Tones and the first 10 random cases per seed")
    a = p.parse_args()
    with TemporaryDirectory() as d:
        test(a, Path(d))
