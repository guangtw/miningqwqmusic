"""Compare annotated percussion in the 20 synthetic Nullsample mixes (CC BY 4.0)."""

import argparse
import csv
import hashlib
import json
import re
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path

import numpy as np
from scipy import signal

from bench import SR, db, lufs, read, render
from catalog import DATA
from fetch import read_range, store

ROOT = (
    "https://huggingface.co/datasets/Maqsudjonpolatov/nullsample-multitrack/"
    "resolve/3b22000b2f3dffc69b9d7654ca62e53f1b153754/"
)
GROUPS = {
    "kick": (("kick",), 32, 170),
    "snare": (("snare", "rim", "clap"), 170, 4800),
    "hat": (("hatOpen", "hatClosed"), 6000, 16000),
}


def catalog(data, fetch):
    mixes = []
    for entry in (DATA / "drums.jsonl").read_text(encoding="utf8").splitlines():
        item = json.loads(entry)
        file = item["file"]
        if not re.fullmatch(r"null/(?:mix/[A-Z0-9-]+\.mp3|annotations/[A-Z0-9-]+\.json)", file):
            raise ValueError(f"Unexpected path {file}")
        path = data / file
        if path.exists():
            raw = path.read_bytes()
        elif fetch:
            if not 0 < item["bytes"] < 8_000_000:
                raise ValueError(file)
            raw = read_range(ROOT + file[5:], 0, item["bytes"], None)
        else:
            raise FileNotFoundError(f"Missing {file}. Add --fetch to get the annotated mixes.")
        if hashlib.sha256(raw).hexdigest() != item["sha256"]:
            raise ValueError(f"Nullsample file differs: {file}")
        if not path.exists():
            store(path, raw)
        if path.suffix == ".mp3":
            mixes.append(path)
    if len(set(mixes)) != 20:
        raise ValueError("Incomplete corpus")
    return mixes


def measure(x, times, low, high):
    sos = signal.butter(4, [low, high], btype="bandpass", fs=SR, output="sos")
    filtered = signal.sosfiltfilt(sos, x, axis=0)
    power = np.mean(filtered**2, axis=1)
    energy = np.r_[0.0, np.cumsum(power)]
    frame = np.rint(times * SR).astype(int)

    def level(start, end):
        a, b = start * 48, end * 48
        return db((energy[frame + b] - energy[frame + a]) / (b - a))

    return np.column_stack((level(0, 40), level(-40, -8), level(48, 88))), db(power.mean())


def analyze(path, programs):
    annotation = path.parents[1] / "annotations" / f"{path.stem}.json"
    meta = json.loads(annotation.read_text(encoding="utf8"))
    x = read(path)
    if abs(len(x) / SR - meta["duration"]) > 0.04:
        raise ValueError(f"Bad mix length {path}")
    times = {}
    inputs = {}
    for name, (keys, lo, hi) in GROUPS.items():
        t = np.array(sorted(set(e["time"] for key in keys for e in meta["drums"][key])))
        if not t.size:
            continue
        t = t[
            (t > 0.1)
            & (t < len(x) / SR - 0.1)
            & (np.diff(t, prepend=-np.inf) >= 0.05)
            & (np.diff(t, append=np.inf) >= 0.092)
        ]
        v, avg = measure(x, t, lo, hi)
        good = v[:, 0] >= avg - 25
        if good.any():
            times[name] = t[good]
            inputs[name] = v[good]
    rows = []
    ref = lufs(x)
    for program in programs:
        y = render(x, program)
        shift = lufs(y) - ref
        for name, t in times.items():
            _, lo, hi = GROUPS[name]
            v, avg = measure(y, t, lo, hi)
            attack, before, tail = (v - inputs[name] - shift).T
            rows.append(
                dict(
                    name=program,
                    track=path.stem,
                    family=name,
                    events=len(t),
                    attack=np.median(attack),
                    tail=np.median(tail),
                    attackVsBefore=np.median(attack - before),
                    attackVsTail=np.median(attack - tail),
                )
            )
    return rows


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("programs", nargs="+")
    p.add_argument("--fetch", action="store_true")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--jobs", type=int, default=2)
    p.add_argument("--out", type=Path, default=Path("results/drums.csv"))
    a = p.parse_args()
    paths = catalog(a.data, a.fetch)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    with ProcessPoolExecutor(a.jobs) as pool, a.out.open("w", newline="") as f:
        for i, rows in enumerate(pool.map(partial(analyze, programs=a.programs), paths)):
            if i == 0:
                writer = csv.DictWriter(f, fieldnames=rows[0].keys())
                writer.writeheader()
            writer.writerows(rows)
            f.flush()
            print("Measured", i + 1, len(paths), flush=True)
