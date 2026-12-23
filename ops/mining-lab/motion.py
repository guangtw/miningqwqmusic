"""Dynamic cue preservation. HRIRs are used in test stimuli only. No playback HRTF."""

import argparse
import csv
import hashlib
import json
from pathlib import Path

import numpy as np
import requests
import soxr
from netCDF4 import Dataset
from scipy import fft, signal

from bench import SR, db, get_jobs, read, render
from catalog import DATA, records
from fetch import store
from scene import pluck

N = 1920
F = np.fft.rfftfreq(N, 1 / SR)


# Centers equally spaced on the ERB-rate scale. Integrate 40 ms spectral
# energies with a fourth-order gammatone magnitude-squared approximation.
def erb(f):
    return 21.4 * np.log10(1 + 0.00437 * f)


CENTERS = (10 ** (np.linspace(erb(160), erb(9200), 24) / 21.4) - 1) / 0.00437
BW = 1.019 * 24.7 * (1 + 0.00437 * CENTERS)
BANK = (1 + ((F[:, None] - CENTERS) / BW) ** 2) ** -4


def measurements(root, fetch):
    items = [json.loads(line) for line in (DATA / "heads.jsonl").read_text().splitlines()]
    if len(items) != 9 or len({r["sha256"] for r in items}) != 9:
        raise ValueError("Check SOFA manifest")
    for item in items:
        file = root / Path(item["file"]).name
        if fetch and not file.exists():
            url = "https://sofacoustics.org/data/database/" + item["file"]
            with requests.get(url, timeout=(15, 60), stream=True) as r:
                r.raise_for_status()
                raw = r.raw.read(item["bytes"] + 1)
            if len(raw) != item["bytes"] or hashlib.sha256(raw).hexdigest() != item["sha256"]:
                raise ValueError(f"Invalid response for {file}")
            store(file, raw)
        if hashlib.sha256(file.read_bytes()).hexdigest() != item["sha256"]:
            raise ValueError(file)
        with Dataset(file) as d:
            if (
                d["SourcePosition"].Type != "spherical"
                or d["Data.SamplingRate"][0] != 44100
                or np.any(d["Data.Delay"][:])
            ):
                raise ValueError(file)
            phi, h, _ = np.asarray(d["SourcePosition"][:]).T
            phi = (phi + 180) % 360 - 180
            use = (abs(phi) <= 65.01) & (abs(h) < 0.01)
            order = np.argsort(phi[use])
            angles = phi[use][order]
            filters = np.asarray(d["Data.IR"][:])[use][order].transpose(2, 0, 1)
            if (
                angles[0] > -64
                or angles[-1] < 64
                or np.diff(angles).min() < 1
                or not np.isfinite(filters).all()
            ):
                raise ValueError(file)
        yield (
            file.stem,
            angles,
            soxr.resample(filters.reshape(len(filters), -1), 44100, SR, quality="VHQ").reshape(
                -1, len(angles), 2
            ),
        )


def move(x, angles, filters):
    # One complete traverse back and forth, starting and ending at center.
    # Crossfade adjacent measured HRIRs. Any interpolation error is common
    # to the reference and the processed signal. No assertion of actual angle.
    az = 62 * np.sin(np.arange(len(x)) * 2 * np.pi / len(x))
    y = np.zeros((len(x), 2))
    for k in range(len(angles)):
        mask = np.zeros(len(angles))
        mask[k] = 1
        g = np.interp(az, angles, mask)
        y += g[:, None] * signal.oaconvolve(x[:, None], filters[:, k, :], axes=0)[: len(x)]
    return y


def cues(stereo):
    w = np.lib.stride_tricks.sliding_window_view(stereo, N, axis=0)[:: N // 4]
    z = fft.rfft(w * signal.windows.hann(N, sym=False))
    l, r = abs(z[:, 0]) ** 2, abs(z[:, 1]) ** 2
    left, right = l @ BANK, r @ BANK
    ild = db(left) - db(right)
    # Estimate the dominant delay from low-frequency interchannel correlation.
    # Evaluate the identical lag range and parabola on the reference and output.
    band = (F >= 125) & (F < 1450)
    cross = (z[:, 0] * z[:, 1].conj()) * band
    corr = fft.irfft(cross) * N / 2
    norm = np.sqrt((l[:, band].sum(1)) * (r[:, band].sum(1)))
    corr = corr[:, np.arange(-43, 44)] / np.maximum(norm[:, None], 1e-20)
    bins = np.arange(len(corr))
    peak = 1 + np.argmax(corr[:, 1:-1], axis=1)
    a, b, c = (corr[bins, peak + i] for i in [-1, 0, 1])
    sub = np.clip(0.5 * (c - a) / np.maximum(2 * b - a - c, 1e-15), -0.5, 0.5)
    lag = (peak + sub - 43) * (1e6 / SR)
    return ild, left + right, lag, b, norm


def score(ref, test):
    ild, power, lag, cc, norm = ref
    other, _, d, coh, _ = cues(test)
    use = power > power.mean() * 0.04
    ok = (cc > 0.65) & (norm > 0.05 * norm.mean())
    if ok.sum() < 10:
        raise ValueError("Not enough frames with reliable delay")
    center = (abs(lag) < 150) & ok
    front = (abs(ild) < 1) & use
    left_right = (abs(ild) > 1) & use
    e = abs(other - ild)
    dt = abs(d - lag)
    pair = use[1:] & use[:-1]

    def med(x):
        return float(np.median(x)) if x.size else None

    return dict(
        cells=use.sum(),
        frames=ok.sum(),
        centerFrames=center.sum(),
        ild=med(e[use]),
        ild95=np.percentile(e[use], 95),
        sideChanges=np.mean((other * ild)[left_right] < 0) if left_right.any() else None,
        centerILD=med(e[front]),
        tracking=med(abs(np.diff(other - ild, axis=0))[pair]),
        itd=med(dt[ok]),
        itd95=np.percentile(dt[ok], 95),
        centerITD=med(dt[center]),
        coherence=med(abs(coh[ok] - cc[ok])),
    )


def validate():
    # A one-sided 6 dB attenuation plus an exact 250 microsecond delay.
    x = np.random.default_rng(921).normal(size=SR)
    a = np.column_stack([x, x])
    b = np.column_stack([x, 0.5 * np.roll(x, 12)])
    check = score(cues(a), b)
    assert 6 < check["ild"] < 6.04 and 248 < check["itd"] < 252, check
    same = score(cues(b), b)
    assert same["ild"] == same["itd"] == same["tracking"] == 0


def run(args):
    validate()
    voices = [
        r
        for r in records()
        if r["fold"] == "dev" and r.get("singer") in ("female7", "female9", "male7", "male9")
    ]
    beds = [r for r in get_jobs("dev") if r["genre"] == "Instrumental"]
    for i, (person, angles, h) in enumerate(measurements(args.heads, args.fetch)):
        print(i + 1, "/", 9, person, flush=True)
        for j, mode in enumerate(["bow", "pluck", "noise", "music"]):
            n = SR * 4
            k = 4 * i + j
            if mode == "music":
                src = read(args.data / beds[i]["file"])[5 * SR : 9 * SR].mean(1)
            else:
                src = pluck(n, [128, 259, 408][i % 3], np.random.default_rng(712667 + k), mode)
            pan = move(src, angles, h)
            pan *= 0.047 / np.std(pan)
            v = read(args.data / voices[k % len(voices)]["file"])
            start = (len(v) - n) // 2
            v = v[start : start + n]
            v = v * (0.096 / np.std(v))
            g = min(0.90 / max(abs(v + pan).max(), abs(v - pan).max()), 1)
            v, pan = v * g, pan * g
            ref = cues(pan)
            for program in args.programs:
                single = render(pan, program)
                mixed = 0.5 * (render(v + pan, program) - render(v - pan, program))
                for case, out in [("single", single), ("mixed", mixed)]:
                    yield dict(head=person, mode=mode, case=case, name=program, **score(ref, out))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("programs", nargs="+")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--heads", type=Path, default=Path("corpus/heads"))
    p.add_argument("--out", type=Path, default=Path("results/motion.csv"))
    p.add_argument("--fetch", action="store_true")
    args = p.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        for i, row in enumerate(run(args)):
            if i == 0:
                w = csv.DictWriter(f, fieldnames=row.keys())
                w.writeheader()
            w.writerow(row)
            if i % 12 == 0:
                f.flush()
