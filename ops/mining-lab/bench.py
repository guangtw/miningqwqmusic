"""Deterministic 48 kHz stereo stimulus/response tests for Mining (no player needed)."""

import csv
import subprocess
import time
from concurrent import futures
from functools import partial
from pathlib import Path

import numpy as np
import soxr
from scipy import fft, signal

from catalog import check, records
from features import load_audio as read

SR = 48000
K = np.array(
    [
        [1.53512485958697, -2.69169618940638, 1.19839281085285, 1.0, -1.69065929318241, 0.73248077421585],
        [1.0, -2.0, 1.0, 1.0, -1.99004745483398, 0.99007225036621],
    ]
)


def db(p):
    return 10 * np.log10(np.maximum(p, 1.0e-22))


def amp(d):
    return 10 ** (d / 20)


def render(x, program, extra=(), *, frames=None):
    frames = len(x) if frames is None else frames
    if program == "dry":
        return x[:frames]
    path = Path(__file__).resolve().parent / "bin" / program / "stage"
    if not path.exists():
        raise FileNotFoundError(f"{path} missing. Build the workers first.")
    data = subprocess.check_output(
        [path, path.with_name("kernels.bin"), str(frames), *extra],
        input=x.astype("<f4", copy=False).tobytes(),
    )
    q = np.frombuffer(data, dtype=np.uint8).reshape(-1, 2, 3).astype(np.int32)
    if len(q) != frames:
        raise ValueError("Output length mismatch")
    return ((q[:, :, 2] << 24) + (q[:, :, 1] << 16) + (q[:, :, 0] << 8)).astype(np.float32) * np.float32(
        2**-31
    )


def lufs(x, return_traces=False):
    # ITU-R BS.1770-5, Annex 1, stereo at 48 kHz. No incomplete blocks.
    y = signal.sosfilt(K, x, axis=0)
    z = np.sum(y * y, axis=1)
    t = z[: len(z) // 480 * 480].reshape(-1, 480).mean(1)
    blocks = np.lib.stride_tricks.sliding_window_view(t, 40)[::10].mean(1)
    audible = blocks[db(blocks) - 0.691 > -70]
    gated = audible[audible > audible.mean() * 0.1] if len(audible) else []
    loudness = float(db(np.mean(gated)) - 0.691) if len(gated) else -np.inf
    if return_traces:
        return loudness, t, blocks
    return loudness


def truepeak(x, mult=8):
    # Independent bandlimited interpolation. Include sample peaks.
    y = soxr.resample(x, SR, SR * mult, quality="VHQ")
    return float(2 * db(max(np.abs(y).max(), np.abs(x).max())))


def spectra(x):
    # Identical analysis on input and output, independent of processor FFTs.
    # 40 ms Hann frames; 20 ms hop. Keep 50 Hz through 16 kHz.
    a = np.lib.stride_tricks.sliding_window_view(x, 1920, axis=0)[::960]
    z = fft.rfft(a * signal.windows.hann(1920, sym=False).astype("f"), axis=-1)[:, :, 2:640]
    return z[:, 0], z[:, 1]


def stats(x, y):
    ix, tx, bx = lufs(x, True)
    iy, ty, by = lufs(y, True)
    if not np.isfinite(ix + iy):
        raise ValueError("Below gate")
    px, py = truepeak(x), truepeak(y)
    gain = iy - ix
    norm = amp(-gain)
    delta = db(by) - db(bx)
    # Comparator: deviation from original 400 ms loudness envelope after matching.
    act = bx > bx.mean() * 0.01
    ed = delta[act] - gain

    # Attack prominence: high positive energy changes over previous 30 ms.
    def crest(t):
        return db(t[3:]) - db((t[:-3] + t[1:-2] + t[2:-1]) / 3)

    attacks = (crest(tx) > 5) & (tx[3:] > tx.mean() * 0.5)
    accent = crest(ty)[attacks] - crest(tx)[attacks]
    out = dict(
        inputLU=ix,
        outLU=iy,
        dLU=gain,
        peak=py,
        peakIn=px,
        dPLR=py - px - gain,
        envRms=np.sqrt(np.mean(ed * ed)),
        env95=np.percentile(abs(ed), 95),
        attackCount=len(accent),
        attack=np.median(accent) if len(accent) else None,
        attackLoss=np.mean(np.maximum(-accent, 0)) if len(accent) else None,
    )
    # Loudness-matched energy in bands including low end and sibilant band.
    a, b = spectra(x)
    u, v = spectra(y * norm)
    L, R, U, V = [abs(z) ** 2 for z in (a, b, u, v)]
    e = L + R
    g = U + V
    freq = np.arange(2, 640) * 25
    for label, lo, hi in [
        ("sub", 50, 100),
        ("punch", 100, 175),
        ("body", 175, 350),
        ("box", 350, 650),
        ("art", 1500, 4000),
        ("hiss", 5500, 9000),
        ("air", 10000, 15000),
    ]:
        k = (freq >= lo) & (freq < hi)
        s1 = e[:, k].sum()
        s2 = g[:, k].sum()
        out["in_" + label] = db(s1) - db(e.sum())
        out[label] = db(s2) - db(s1)
    out["bodyArt"] = out["body"] - out["art"]
    # Stereo level differences and phase on energetic, bilateral TF cells.
    # Exclude one-sided bins to avoid an undefined reference phase.
    mask = (e > np.mean(e) * 0.01) & (freq >= 100) & (freq < 9000) & (L > e * 0.015) & (R > e * 0.015)
    ratio = np.maximum(e[mask], 0) ** 0.5

    def avg(z, w):
        return np.sum(w * z, dtype="d") / max(1e-15, w.sum(dtype="d"))

    ld = np.abs((db(U[mask]) - db(V[mask])) - (db(L[mask]) - db(R[mask])))
    out["ild"] = avg(ld, ratio)
    out["ild2"] = avg(ld > 2, ratio)
    lo = mask & (freq < 1450)
    phase_error = np.abs(np.angle((u[lo] * v[lo].conj()) * (a[lo].conj() * b[lo])))
    out["ipd"] = avg(phase_error, np.sqrt(e[lo])) * 180 / np.pi
    # Complex direction (chordal distance) includes hard pans, ignores common gain and phase.
    d = abs(a * v - b * u) / np.sqrt(np.maximum(e * g, 1e-24))
    weight = np.sqrt(e) * ((e > np.mean(e) * 0.01) & (freq < 12000))
    out["direction"] = avg(d, weight)
    # Centered frequencies: amount of energy carried into side.
    mm, ss, m2, s2 = [abs(z) ** 2 for z in (a + b, a - b, u + v, u - v)]
    ctr = (ss < 0.001 * mm) & (mm > np.mean(e)) & (freq > 150) & (freq < 5000)
    out["ctrLeak"] = db(s2[ctr].sum()) - db(m2[ctr].sum()) if np.any(ctr) else None

    # Side-to-mid ratio in audible spectrum and changes in side-vs-mid envelope.
    def width(m, s, band):
        ma = m[:, band].sum(1)
        sa = s[:, band].sum(1)
        return db(sa.sum()) - db(ma.sum()), db(sa) - db(ma)

    for name, k in [("width", (freq > 150) & (freq <= 8000)), ("lowWidth", freq <= 150)]:
        w0, r0 = width(mm, ss, k)
        w1, r1 = width(m2, s2, k)
        out["in_" + name] = w0
        out[name] = (w1 - w0) if w0 > -40 else None
        if name == "width":
            ok = (r0 > -28) & (r0 < 8) & (e.sum(1) > e.sum(1).mean() * 0.01)
            dw = r1[ok] - r0[ok]
            out["widthSD"] = np.std(dw) if len(dw) >= 10 else None
    return out


def get_jobs(fold="dev"):
    rows = records()
    check(rows)
    return [r for r in rows if r["fold"] == fold and "track" in r]


def run(job, programs, seconds, data):
    x = read(data / job["file"])[: int(seconds * SR)]
    if len(x) < SR or not np.isfinite(lufs(x)):
        raise ValueError(job["file"])
    ret = []
    for name in programs:
        t = time.monotonic()
        y = render(x, name)
        rt = (time.monotonic() - t) * SR / len(x)
        metrics = stats(x, y)
        line = dict(
            name=name,
            track=job["track"],
            genre=job["genre"],
            artist_id=job["artist_id"],
            fold=job["fold"],
            duration=len(x) / SR,
            rt=rt,
            **metrics,
        )
        ret.append(line)
    return ret


def main():
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("programs", nargs="+")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--seconds", type=float, default=30)
    p.add_argument("--fold", choices=["dev", "eval"], default="dev")
    p.add_argument("--out", type=Path, default=Path("results/tracks.csv"))
    p.add_argument("--jobs", type=int, default=3)
    p.add_argument("--limit", type=int)
    p.add_argument("--stride", type=int, default=1)
    args = p.parse_args()
    jobs = get_jobs(args.fold)[:: args.stride][: args.limit]
    work = partial(run, programs=args.programs, seconds=args.seconds, data=args.data)
    start = time.monotonic()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with futures.ProcessPoolExecutor(args.jobs) as ex, args.out.open("w", newline="") as file:
        for i, rows in enumerate(ex.map(work, jobs)):
            if i == 0:
                writer = csv.DictWriter(file, fieldnames=rows[0].keys())
                writer.writeheader()
            writer.writerows(rows)
            file.flush()
            if i % 8 == 0:
                print(i + 1, len(jobs), round(time.monotonic() - start, 1), flush=True)


if __name__ == "__main__":
    main()
