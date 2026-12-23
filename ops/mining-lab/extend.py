"""Append a fixed set of training-only microphone, doubling and stereo ambience variants."""

import argparse
import tempfile
from concurrent.futures import ProcessPoolExecutor
from hashlib import file_digest
from pathlib import Path

import numpy as np
from scipy import signal

from augment import color
from bench import amp
from catalog import check, records, speech
from features import FS, balanced_fixture, labeled, rms

SEED = 741138
SAMPLES = 2048


# Single early reflections or colored, exponentially decaying late fields.
# These are augmentations of the known source, never added during playback.
def smear(x, g, db, late=False):
    d = np.zeros_like(x)
    for ch in range(2):
        a = x[:, ch]
        if late:
            tt = np.arange(int(0.36 * FS)) / FS
            h = (
                g.normal(size=len(tt))
                * np.exp(-tt / g.uniform(0.055, 0.123))
                * (tt > g.uniform(0.006, 0.035))
            )
            d[:, ch] = signal.fftconvolve(a, h)[: len(a)]
        else:
            lag = g.integers(8, 2400)
            d[lag:, ch] = a[:-lag]
    h = signal.butter(2, [g.uniform(100, 520), g.uniform(3400, 15300)], fs=FS, output="sos", btype="bandpass")
    d = signal.sosfilt(h, d, axis=0)
    return x + d * amp(db) * rms(x) / max(1e-6, rms(d))


def simulate(bed, voice, seed, mode):
    b, v = balanced_fixture(bed, voice, seed, mode)
    g = np.random.default_rng(seed + 32157)
    # Vary vocal stereo from nearly centered to wet and doubled.
    width = g.choice([0, 0, 0.07, 0.25, 0.56, 1, 1, 1.25])
    v = v.mean(1, keepdims=True) * (1 - width) + width * v
    v = smear(v, g, g.uniform(-48, -8), g.random() < 0.7)
    if g.random() < 0.47:
        v = smear(v, g, g.uniform(-40, -5), g.random() < 0.25)
    if g.random() < 0.6:
        level = rms(v)
        v = color(v, g)
        v *= level / max(1.0e-5, rms(v))
    if g.random() < 0.64:
        level = rms(v)
        v = np.tanh(v * g.uniform(0.12, 0.71) / max(1.0e-5, level))
        v *= level / max(1.0e-5, rms(v))
    if g.random() < 0.28 and mode != "solo":
        b = smear(b, g, g.uniform(-48, -18), g.random() < 0.4)
    if g.random() < 0.22:
        v = v.mean(1, keepdims=True).repeat(2, axis=1)
        b = b.mean(1, keepdims=True).repeat(2, axis=1)
    if g.random() < 0.21:
        h = signal.butter(3, g.uniform(7300, 18900), fs=FS, output="sos")
        v = signal.sosfilt(h, v, axis=0)
        b = signal.sosfilt(h, b, axis=0)
    level = amp(g.uniform(-85, -45)) * max(0.035, rms(v)) if g.random() < 0.65 else 0
    v = v + level * g.normal(size=v.shape)
    common = min(1, 1.12 / max(1.0e-6, abs(b + v).max()))
    return np.float32(b * common), np.float32(v * common)


def make(job):
    bed, voice, seed, mode = job
    x, t, w = labeled(*simulate(bed, voice, seed, mode))
    w = w.ravel()
    if w.sum() < 1e-6:
        raise ValueError(f"Empty fixture {bed}/{voice}/{seed}")
    idx = np.random.default_rng(seed + 1).choice(w.size, SAMPLES, p=w / w.sum())
    return np.column_stack([x.reshape(-1, 64)[idx], t.ravel()[idx].astype("f")])


def jobs(data):
    rows = records()
    check(rows)
    train = [r for r in rows if r["fold"] == "train"]
    beds = sorted(data / r["file"] for r in train if "track" in r)
    # Preserve the Mandarin subset used for the published run.
    voices = sorted(data / r["file"] for r in train if "singer" in r)
    chinese = sorted(data / r["file"] for r in speech() if r["lang"] == "cmn_hans_cn")
    assert chinese == sorted(data / r["file"] for r in speech())[:32]
    voices += chinese
    rng = np.random.default_rng(SEED)
    work = []
    for bed in beds:
        for mode in ["solo", "solo", "mix", "mix", "mix", "mono"]:
            work.append((bed, voices[rng.integers(len(voices))], SEED + len(work) * 7, mode))
    return work


def extend(args):
    if args.base.resolve() == args.out.resolve():
        raise ValueError("Keep the original training matrix")
    work = jobs(args.data)
    base = np.load(args.base, mmap_mode="r", allow_pickle=False)
    if base.dtype != np.float32 or base.ndim != 2 or base.shape[1] != 65:
        raise ValueError("Invalid base matrix")
    shape = (len(base) + len(work) * SAMPLES, 65)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out.parent) as d:
        temp = Path(d) / "extended.npy"
        data = np.lib.format.open_memmap(temp, mode="w+", dtype=np.float32, shape=shape)
        data[: len(base)] = base
        with ProcessPoolExecutor(args.workers) as pool:
            for i, z in enumerate(pool.map(make, work)):
                start = len(base) + i * SAMPLES
                data[start : start + SAMPLES] = z
                if (i + 1) % 100 == 0:
                    print(i + 1, "/", len(work), flush=True)
        data.flush()
        del data
        temp.replace(args.out)
    with args.out.open("rb") as f:
        print("Prepared", shape, "SHA-256", file_digest(f, "sha256").hexdigest(), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--base", type=Path, default=Path("model/bins.npy"))
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("model/extended.npy"))
    p.add_argument("--workers", type=int, default=3)
    extend(p.parse_args())
