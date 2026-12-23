"""Prepare reproducible, energy-weighted training samples without loading all audio into RAM."""

import argparse
import tempfile
from concurrent.futures import ProcessPoolExecutor
from hashlib import file_digest
from pathlib import Path

import numpy as np

from augment import vary
from catalog import check, records, speech
from features import labeled


def make_sample(job):
    bed, voice, seed, count, mode = job
    x, target, weight = labeled(*vary(bed, voice, seed, mode))
    w = weight.ravel()
    if w.sum() < 1e-6:
        raise ValueError(f"Empty fixture {bed}/{voice}/{seed}")
    idx = np.random.default_rng(seed + 1).choice(len(w), count, replace=True, p=w / w.sum())
    return np.column_stack([x.reshape(-1, 64)[idx], target.ravel()[idx].astype("f")])


def jobs(args):
    rows = records()
    check(rows)
    train = [r for r in rows if r["fold"] == "train"]
    beds = sorted(args.data / r["file"] for r in train if "track" in r)
    voices = sorted(args.data / r["file"] for r in train if "singer" in r)
    speech_paths = [] if args.no_speech else sorted(args.data / r["file"] for r in speech())
    rng = np.random.default_rng(args.seed)
    work = []
    for b in beds:
        for mode in ["mix"] * 7 + ["solo"] * 2 + ["mono"] * 2:
            work.append(
                (b, voices[rng.integers(len(voices))], args.seed + 11 * len(work), args.samples, mode)
            )
    for voice in speech_paths:
        for mode in ["mix", "mix", "solo"]:
            work.append(
                (beds[rng.integers(len(beds))], voice, args.seed + 11 * len(work), args.samples, mode)
            )
    print(
        "Training recordings:",
        len(beds),
        len(voices),
        len(speech_paths),
        "fixtures:",
        len(work),
        flush=True,
    )
    return work


def prepare(args):
    work = jobs(args)
    args.out.parent.mkdir(exist_ok=True, parents=True)
    shape = (len(work) * args.samples, 65)
    # One writer, deterministic job order. A failed run never installs a partial matrix.
    with tempfile.TemporaryDirectory(dir=args.out.parent) as d:
        temp = Path(d) / "weighted.npy"
        data = np.lib.format.open_memmap(temp, mode="w+", dtype=np.float32, shape=shape)
        with ProcessPoolExecutor(args.workers) as pool:
            for i, arr in enumerate(pool.map(make_sample, work)):
                data[i * args.samples : (i + 1) * args.samples] = arr
                if (i + 1) % 100 == 0:
                    print(i + 1, "/", len(work), flush=True)
        data.flush()
        del data
        temp.replace(args.out)
    with args.out.open("rb") as f:
        print("Prepared", shape, "SHA-256", file_digest(f, "sha256").hexdigest(), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path("corpus"))
    parser.add_argument("--out", type=Path, default=Path("model/bins.npy"))
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--samples", type=int, default=2048)
    parser.add_argument("--seed", type=int, default=69023)
    parser.add_argument("--no-speech", action="store_true")
    prepare(parser.parse_args())
