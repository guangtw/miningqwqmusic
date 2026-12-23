"""Test that tolerated trailing input cannot alter the last audible frame or its true peak."""

import argparse
import csv
from pathlib import Path

import numpy as np

from bench import SR, render
from peaks import measures


def cases():
    rng = np.random.default_rng(765512873)
    n = 2458
    for i in range(35):
        x = np.zeros((n + 3000, 2))
        x[n + i * 3 : n + i * 3 + 8, 0] = 2
        yield "outside", x, n
    for hz in [20, 67, 146, 357, 1234, 4200, 9291, 10950, 12551, 16365, 19872, 22310, 23501]:
        for i in range(18):
            x = 2 * np.sin(2 * np.pi * hz * np.arange(n + 3000) / SR + np.pi * i / 18)
            yield str(hz), np.column_stack([x, x * 0.5]), n
    for i in range(240):
        x = rng.normal(size=(n + 3000, 2))
        x *= 2 / abs(x).max()
        if i % 3 == 1:
            x = np.sign(x) * 1.5
        elif i % 3 == 2:
            x[n - 3 : n + 100] = 1.5
        yield f"random{i % 3}", x, n


def run(program, out):
    altered = over = 0
    worst = -np.inf
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["id", "type", "peak", "trimmedPeak", "diffPeak", "diffRms"])
        for i, (kind, x, n) in enumerate(cases()):
            a = render(x, program, frames=n)
            b = render(x[:n], program)
            peak = max(measures(a).values())
            ref = max(measures(b).values())
            altered += int(not np.array_equal(a, b))
            over += int(peak > -1)
            worst = max(peak, worst)
            w.writerow([i, kind, peak, ref, float(abs(a - b).max()), float(np.mean((a - b) ** 2) ** 0.5)])
    print(i + 1, "cases, altered", altered, "above -1 dBTP", over, "maximum dBTP", worst)
    if altered or over:
        raise ValueError("Unexpected processing at a duration boundary")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--program", default="v5")
    p.add_argument("--out", type=Path, default=Path("results/boundaries.csv"))
    a = p.parse_args()
    run(a.program, a.out)
