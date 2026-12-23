"""Panned instruments, variable pitch, struck attacks and timing differences."""

import csv
from concurrent import futures
from functools import partial
from pathlib import Path

import numpy as np
from scipy import signal

from bench import SR, db, read, render, spectra
from catalog import records


def pluck(n, f0, rng, mode):
    t = np.arange(n) / SR
    x = np.zeros(n)
    if mode == "bow":
        phase = (
            f0
            * 2
            * np.pi
            * (t + 0.00029 * np.sin(2 * np.pi * 5.1 * t) + 0.00043 * np.sin(2 * np.pi * 1.8 * t))
        )
        for k in range(1, min(30, int(8500 / f0))):
            x += np.sin(phase * k + rng.uniform(0, 2 * np.pi)) / k**0.87
        x *= np.sin(t * 2 * np.pi * 0.97) * np.sin(np.minimum(1, t * 10) * np.pi / 2)
    elif mode == "pluck":
        for beat in np.arange(0.05, n / SR, 0.37):
            q = t - beat
            freq = f0 * rng.choice([1, 1.25, 1.3333, 1.5, 0.75, 1.67])
            clip = np.clip(q, 0, 1)
            onset = (q > 0) * np.minimum(clip * 650, 1) * (q < 1)
            for k in range(1, min(24, int(10500 / freq))):
                x += (
                    np.sin(
                        2 * np.pi * q * k * freq * np.sqrt(1 + 0.00012 * k * k) + rng.uniform(0, 2 * np.pi)
                    )
                    * np.exp(-clip * (5 + k * 0.72))
                    * onset
                    / k**0.83
                )
    else:
        a = signal.sosfilt(
            signal.butter(3, [180, 12700], fs=SR, btype="bandpass", output="sos"), rng.normal(size=n)
        )
        for start in np.arange(0.04, n / SR, 0.255):
            q = np.clip(t - start, 0, 1)
            x += (
                (a + 0.65 * np.sin(2 * np.pi * f0 * q))
                * np.minimum(q * 4500, 1)
                * np.exp(-q * rng.uniform(12, 29))
            )
    return x / np.std(x)


def cue(ref, out):
    l, r = spectra(ref)
    u, v = spectra(out)
    f = np.arange(2, 640) * 25
    power = abs(l) ** 2 + abs(r) ** 2
    good = (power > 0.15 * np.mean(power)) & (f >= 125) & (f < 8500)
    w = power**0.5 * good
    w /= w.sum()
    dc = abs((db(abs(l) ** 2) - db(abs(r) ** 2)) - (db(abs(u) ** 2) - db(abs(v) ** 2)))
    short = np.abs(
        db(np.sum(abs(u) ** 2, axis=1))
        - db(np.sum(abs(v) ** 2, axis=1))
        - db(np.sum(abs(l) ** 2, axis=1))
        + db(np.sum(abs(r) ** 2, axis=1))
    )
    active = power.sum(1) > power.sum(1).mean() * 0.12
    # Equivalent time change from wrapped phase. Meaningful only in the low band.
    d = abs(np.angle((u * v.conj()) * (l.conj() * r))) / (np.pi * 2 * f) * 1e6
    low = w * (f < 1450)
    return dict(
        ild=np.sum(w * dc),
        large=np.sum(w * (dc > 1)),
        delay=np.sum(low * d) / low.sum(),
        p95=np.percentile(short[active], 95),
    )


def work(i, programs, data):
    n = SR * 4
    rng = np.random.default_rng(274708 + i)
    mode = ["bow", "pluck", "noise"][i % 3]
    f0 = [113, 254, 448, 780][(i // 3) % 4]
    lag = [0, 8, 21][i // 12]
    right = [0.35, 0.55, 0.79, 0.91][(i // 3 + i // 12) % 4]
    x = 0.047 * pluck(n, f0, rng, mode)
    pan = np.column_stack((x, right * np.pad(x, (lag, 0))[:n]))
    voices = [
        s["file"]
        for s in records()
        if s["fold"] == "dev" and s.get("singer") in ["female7", "female9", "male7", "male9"]
    ]
    voice = read(data / voices[i % len(voices)])
    k = (len(voice) - n) // 2
    v = voice[k : k + n]
    v = v * (0.096 / np.std(v))
    factor = min(0.90 / max(abs(v + pan).max(), abs(v - pan).max()), 1)
    v, pan = (z * factor for z in (v, pan))
    out = []
    # Polarity pairs recover the odd response to a panned instrument
    # in the presence of a louder vocal. The stage is nonlinear.
    for program in programs:
        alone = render(pan, program)
        over = (render(v + pan, program) - render(v - pan, program)) * 0.5
        for case, x in [("single", alone), ("mixed", over)]:
            out.append(
                dict(
                    name=program, fixture=i, mode=mode, f0=f0, lag=lag, side=right, case=case, **cue(pan, x)
                )
            )
    return out


if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("programs", nargs="+")
    p.add_argument("--out", type=Path, default=Path("results/scene.csv"))
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--jobs", type=int, default=2)
    args = p.parse_args()
    args.out.parent.mkdir(exist_ok=True, parents=True)
    with futures.ProcessPoolExecutor(args.jobs) as pool, open(args.out, "w") as f:
        for i, rows in enumerate(
            pool.map(partial(work, programs=args.programs, data=args.data), range(36))
        ):
            if not i:
                w = csv.DictWriter(f, fieldnames=rows[0].keys())
                w.writeheader()
            w.writerows(rows)
            f.flush()
