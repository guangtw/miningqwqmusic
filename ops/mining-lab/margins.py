"""Stress test fixed post-limiter trims through software codecs, with no listener weighting."""

import argparse
import csv
import subprocess
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import numpy as np
from scipy import signal

from archives import archive, audio
from bench import SR, amp, get_jobs, lufs, render, truepeak
from codecs_check import CMD, F32, decode


def convert(y, codec, tmp):
    if codec == "sbc":
        # The ffmpeg 7.1 SBC encoder/decoder pair has a 73 sample delay at 48 kHz.
        # It outputs s16, so also count samples that touch the decoded PCM rails.
        bits = subprocess.check_output(
            [*CMD, "-v", "error", *F32, "-i", "pipe:0", "-c:a", "sbc", "-b:a", "328k", "-f", "sbc", "pipe:1"],
            input=np.pad(y, ((0, 384), (0, 0))).astype("<f4").tobytes(),
        )
        raw = subprocess.check_output(
            [*CMD, "-v", "error", "-f", "sbc", "-i", "pipe:0", *F32, "pipe:1"], input=bits
        )
        return np.frombuffer(raw, dtype="<f4").reshape(-1, 2)[73 : 73 + len(y)]
    out = tmp / "loop.m4a"
    if codec.startswith("fdk"):
        # Optional external fdkaac CLI. ISO gapless metadata (-G 1) for decoding in FFmpeg.
        cmd = [
            "fdkaac",
            "-S",
            "-b",
            codec[3:] + "000",
            "-p",
            "2",
            "-G",
            "1",
            "-R",
            "--raw-format",
            "F32L",
            "--raw-rate",
            "48000",
            "-o",
            out,
            "-",
        ]
    else:
        cmd = [
            *CMD,
            "-v",
            "error",
            "-y",
            *F32,
            "-i",
            "pipe:0",
            "-c:a",
            "aac",
            "-b:a",
            codec + "k",
            "-threads",
            "1",
            out,
        ]
    subprocess.run(cmd, input=y.astype("<f4").tobytes(), check=True)
    return decode(out)[: len(y)]


def preflight(codecs):
    with TemporaryDirectory() as tmp:
        x = np.random.default_rng(871389).normal(0, 0.14, (SR, 2)).astype("<f4")
        for codec in codecs:
            y = convert(x, codec, Path(tmp))
            shift = signal.correlate(y[:, 0], x[:, 0], method="fft").argmax() + 1 - len(x)
            if len(x) != len(y) or shift:
                raise ValueError(f"Unexpected delay/padding with {codec}: {shift}")


def check(record, args):
    if args.album:
        with ZipFile(args.archives / "masters_stereo.zip") as z:
            source = audio(z, record["file"])
        # Find the loudest full non-overlapping 30 s block using only the input.
        n = 30 * SR
        start = max(range(0, len(source) - n + 1, n), key=lambda i: lufs(source[i : i + n]))
        # Include history before the window to avoid startup effects.
        x = source[start : start + n]
        y = render(source[: start + n], args.program)[start:]
    else:
        x = decode(args.data / record["file"])
        y = render(x, args.program)
    levels = [lufs(x), lufs(y), truepeak(y)]
    with TemporaryDirectory() as tmp:
        rows = []
        for gain in args.gains:
            u = y * amp(gain)
            for codec in args.codecs:
                v = convert(u, codec, Path(tmp))
                if len(v) != len(y) or not np.isfinite(v).all():
                    raise ValueError(codec)
                rows.append(
                    [
                        record["track"],
                        record["genre"],
                        codec,
                        gain,
                        *levels,
                        truepeak(v),
                        np.abs(v).max(),
                        np.sum(abs(v) >= 32767 / 32768),
                        10 * np.log10(np.mean((u - v) ** 2) / np.mean(u**2)),
                    ]
                )
        return rows


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--program", default="v5")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("results/margins.csv"))
    p.add_argument("--archives", type=Path, default=Path("corpus/extra"))
    p.add_argument("--gains", nargs="+", type=float, default=[0, -0.8, -1.35])
    p.add_argument(
        "--codecs",
        nargs="+",
        choices=["256", "128", "sbc", "fdk256", "fdk128"],
        default=["256", "128", "sbc"],
    )
    p.add_argument("--jobs", type=int, default=2)
    p.add_argument("--album", action="store_true")
    args = p.parse_args()
    preflight(args.codecs)
    jobs = get_jobs("dev")
    if args.album:
        with ZipFile(archive(args.archives, "masters_stereo.zip", False)) as z:
            jobs = [
                {"track": i, "genre": "AlbumDB", "file": name}
                for i, name in enumerate(sorted(n for n in z.namelist() if n.endswith(".wav")), 1)
            ]
    args.out.parent.mkdir(exist_ok=True, parents=True)
    with ProcessPoolExecutor(args.jobs) as pool, args.out.open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(
            ["track", "genre", "codec", "gain", "inLU", "outLU", "peak", "after", "sample", "full", "err"]
        )
        for i, rows in enumerate(pool.map(partial(check, args=args), jobs), 1):
            w.writerows(rows)
            f.flush()
            print(i, "/", len(jobs), flush=True)
