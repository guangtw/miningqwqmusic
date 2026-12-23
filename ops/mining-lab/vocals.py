"""Estimate vocal color and interactions with the backing using matched polarity pairs."""

import csv
from concurrent import futures
from functools import partial
from pathlib import Path

import numpy as np

from bench import SR, amp, db, get_jobs, lufs, read, render, spectra
from catalog import records


def pairs(fold):
    mus = [j for j in get_jobs(fold) if j["genre"] == "Instrumental"]
    singers = [j for j in records() if "singer" in j and j["fold"] == fold]
    for i, item in enumerate(singers):
        yield item, mus[i % len(mus)], (-5, 0, 3)[i % 3]


def make(pair, data):
    item, bed, ratio = pair
    raw = read(data / item["file"])
    n = min(len(raw), 12 * SR)
    a = raw[(len(raw) - n) // 2 :][:n].copy()
    b = read(data / bed["file"])[SR:][:n].copy()
    b *= amp(-22 - lufs(b))
    a *= amp(-22 + ratio - lufs(a))
    top = max(np.abs(a + b).max(), np.abs(a - b).max())
    factor = min(1, 0.81 / max(top, 1e-9))
    return b * factor, a * factor


def measure(pair, progs, data):
    bed, voice = make(pair, data)
    item, track, ratio = pair
    return projection(bed, voice, progs, track["track"], item["singer"], item["file"], ratio)


def projection(bed, voice, progs, track, singer, filename, ratio):
    results = []
    # Project output onto the two independent input components, as well as polarity
    # paired renders of the same two stems. Captures nonlinear interactions; does not
    # assert a perfect source separation or change of subjective loudness.
    cut = slice(SR // 2, -SR // 2)
    a = voice[cut]
    b = bed[cut]
    vec = np.column_stack((a.ravel(), b.ravel())).astype("d")
    gv, gb = np.linalg.solve(vec.T @ vec, vec.T)
    gv = gv.reshape(a.shape)
    gb = gb.reshape(a.shape)

    def power(x):
        return db(np.mean(x * x, dtype="d"))

    def side(x):
        return x[:, 0] - x[:, 1]

    def norm(x):
        return x / np.sqrt(np.mean(x * x))

    for program in progs:
        plus = render(bed + voice, program)[cut]
        minus = render(bed - voice, program)[cut]
        original = render(bed, program)[cut]
        mixv = (plus - minus) * 0.5
        mixb = (plus + minus) * 0.5
        gainv = np.sum(mixv * gv)
        gainb = np.sum(mixb * gb)

        # common-gain normalized error against same processed backing on its own
        def error(x, y):
            return power(norm(x) - norm(y))

        out = dict(
            track=track,
            name=program,
            singer=singer,
            file=filename,
            ratio=ratio,
            voiceAdv=2 * db(gainv / gainb),
            sideLeak=power(side(mixv)) - power(a[:, 0] * 2 * gainv),
            bedError=error(mixb, original),
            bedOriginalError=error(mixb, b),
            voiceError=error(mixv, a),
            sideDrift=(power(side(mixb)) - power(mixb)) - (power(side(original)) - power(original))
            if power(side(b)) > power(b) - 40
            else None,
        )
        s1 = spectra(a)[0]
        s2 = spectra(mixv)[0]
        freq = np.arange(2, 640) * 25
        for key, lo, hi in [("warm", 150, 400), ("art", 1500, 4000), ("hiss", 5500, 9000)]:
            k = (freq >= lo) & (freq < hi)
            out[key] = db(np.sum(abs(s2[:, k]) ** 2) / np.sum(abs(s1[:, k]) ** 2)) - 2 * db(gainv)
        results.append(out)
    return results


if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("programs", nargs="+")
    p.add_argument("--fold", choices=["dev", "eval"], default="dev")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("results/vocal.csv"))
    p.add_argument("--jobs", type=int, default=3)
    args = p.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    work = partial(measure, progs=args.programs, data=args.data)
    with futures.ProcessPoolExecutor(args.jobs) as ex, args.out.open("w", newline="") as f:
        for i, rows in enumerate(ex.map(work, pairs(args.fold))):
            if not i:
                w = csv.DictWriter(f, fieldnames=rows[0].keys())
                w.writeheader()
            w.writerows(rows)
            f.flush()
