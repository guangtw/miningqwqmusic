"""Sensitivity of equal-LUFS excerpts to a second loudness model. No preference predictions."""

import argparse
import csv
from pathlib import Path

import numpy as np
from mosqito.sq_metrics import loudness_zwst, sharpness_din_from_loudness

from bench import SR, amp, lufs, render
from codecs_check import cases, decode


def inspect(signal, active):
    # 1 second non-overlapping blocks. Zwicker stationary approximation
    # applied independently to each channel, then arithmetic means. No
    # binaural summation, headphone response or ear-canal transfer model.
    blocks = signal.reshape(-1, SR, 2)[active]
    x = blocks.transpose(1, 0, 2).reshape(SR, -1)
    n, specific, bark = loudness_zwst(x, SR, field_type="free")
    sharp = sharpness_din_from_loudness(n.copy(), specific)
    if not np.isfinite(n).all() or not np.isfinite(sharp).all() or n.max() < 0.1:
        raise ValueError("Invalid stationary loudness")
    # Fractions of total specific loudness in broad Bark intervals.
    # The first four are roughly 0–150, 150–350, 350–600 and 1500–3900 Hz.
    spectrum = specific.sum(1)
    spectrum /= spectrum.sum()

    def part(low, high):
        return spectrum[(bark > low) & (bark <= high)].sum()

    body = part(1.5, 3.5)
    presence = part(11, 17)
    return dict(
        sone=n.mean(),
        sharpness=np.average(sharp, weights=n),
        bass=part(0, 1.5),
        body=body,
        box=part(3.5, 5.5),
        presence=presence,
        treble=part(18, 24),
        ratio=body / max(1e-10, presence),
    )


def study(args):
    for i, (group, track) in enumerate(cases()):
        if group != "systematic":
            continue
        x = decode(args.data / track["file"])[: 20 * SR]
        ref = x[8 * SR :]
        energy = np.mean(ref.reshape(-1, 2 * SR).astype("d") ** 2, axis=1)
        active = energy > 0.01 * energy.mean()
        level = lufs(ref)
        print(i + 1, track["track"], flush=True)
        for name in args.programs:
            y = render(x, name)[8 * SR :].astype("d")
            z = y * amp(level - lufs(y))
            if abs(level - lufs(z)) > 0.05:
                raise ValueError("Check loudness matching")
            for spl in [65, 80]:
                # The unprocessed excerpt's combined RMS sets the hypothetical
                # physical scale once per track. Never calibrate on volunteers.
                scale = 2e-5 * amp(spl) / np.sqrt(energy.mean())
                yield dict(
                    track=track["track"],
                    genre=track["genre"],
                    name=name,
                    spl=spl,
                    windows=active.sum(),
                    **inspect(z * scale, active),
                )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("programs", nargs="+")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("results/perception.csv"))
    args = p.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        for i, row in enumerate(study(args)):
            if not i:
                w = csv.DictWriter(f, fieldnames=row.keys())
                w.writeheader()
            w.writerow(row)
            if i % 10 == 0:
                f.flush()
