"""FFmpeg decode path, second meter and repeat lossy encoding. These are not Bluetooth captures."""

import argparse
import csv
import os
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from scipy import signal

from bench import SR, amp, get_jobs, lufs, render, stats, truepeak
from build import ROOT

RATE_FILTER = "aresample=48000:filter_size=96:cutoff=0.935:kaiser_beta=11.5:tsf=dblp"
CMD = [
    os.environ.get("MINING_FFMPEG", "ffmpeg"),
    "-nostdin",
    "-hide_banner",
    "-threads",
    "1",
    "-filter_threads",
    "1",
]
F32 = ["-f", "f32le", "-ar", "48000", "-ac", "2"]
CODECS = {
    "aac128": ("aac", "128k", "m4a"),
    "aac256": ("aac", "256k", "m4a"),
    "mp3192": ("libmp3lame", "192k", "mp3"),
}
# Disclose cases selected from the primary results separately.
EXCEPTIONS = [64865, 154308, 110266, 127996]


def decode(path):
    args = ["-v", "error", "-i", path, "-map", "0:a:0", "-af", RATE_FILTER, *F32, "pipe:1"]
    raw = subprocess.check_output([*CMD, *args])
    return np.frombuffer(raw, dtype="<f4").reshape(-1, 2)


def meter(x):
    p = subprocess.run(
        [*CMD, *F32, "-i", "pipe:0", "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"],
        input=x.astype("<f4").tobytes(),
        stderr=subprocess.PIPE,
        check=True,
    )
    summary = p.stderr.decode("utf8", "replace").rsplit("Summary:", 1)[-1]
    level = float(re.search(r"\bI:\s+([-0-9.]+) LUFS", summary).group(1))
    peak = float(re.search(r"Peak:\s+([-0-9.]+) dBFS", summary).group(1))
    return level, peak


def encode(x, codec, tmp):
    enc, rate, suffix = CODECS[codec]
    file = tmp / ("loop." + suffix)
    subprocess.run(
        [*CMD, "-v", "error", "-y", *F32, "-i", "pipe:0", "-c:a", enc, "-b:a", rate, "-threads", "1", file],
        input=x.astype("<f4").tobytes(),
        check=True,
    )
    y = decode(file)[: len(x)]
    if len(y) != len(x):
        raise ValueError("Unexpected sample loss in " + enc)
    # MP4/MP3 gapless metadata must have removed encoder padding.
    c = sum(signal.correlate(y[:, k], x[256:-256, k], mode="valid", method="fft") for k in range(2))
    if np.argmax(c) != 256:
        raise ValueError(f"Offset in {codec}: {np.argmax(c) - 256} samples")
    return y


def cases():
    tracks = get_jobs("eval")
    for genre in sorted({r["genre"] for r in tracks}):
        for r in [r for r in tracks if r["genre"] == genre][::4]:
            yield "systematic", r
    for track in EXCEPTIONS:
        yield "posthoc", next(r for r in tracks if r["track"] == track)


def compare(item, args, tmp):
    group, rec = item
    x = decode(args.data / rec["file"])[: SR * 20]
    pairs = {k: render(x, k)[8 * SR :] for k in ("dry", "v4", "v5")}
    target = min(-18, min(lufs(q) - truepeak(q) - 2 for q in pairs.values()))
    ref = pairs["dry"] * amp(target - lufs(pairs["dry"]))
    for name, y in pairs.items():
        level = lufs(y)
        matched = y * amp(target - level)
        check, pk = meter(y)
        for codec in ["pcm", *CODECS]:
            variant = matched if codec == "pcm" else encode(matched, codec, tmp)
            metric = stats(ref, variant)
            actual = np.nan
            if name == "v5":
                actual = truepeak(y if codec == "pcm" else encode(y, codec, tmp))
            yield dict(
                group=group,
                name=name,
                codec=codec,
                track=rec["track"],
                genre=rec["genre"],
                unscaledPeak=actual,
                unscaledLU=level,
                meterLU=check,
                meterPeak=pk,
                **{
                    k: metric[k]
                    for k in [
                        "peak",
                        "ild",
                        "ipd",
                        "direction",
                        "widthSD",
                        "bodyArt",
                        "hiss",
                        "envRms",
                        "attack",
                        "attackLoss",
                        "dLU",
                    ]
                },
            )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("results/codecs.csv"))
    args = p.parse_args()
    if RATE_FILTER not in (ROOT / "src/lib/music/mining-stream.ts").read_text():
        raise ValueError("Update the conversion test for the current source path")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as temp, args.out.open("w", newline="") as f:
        writer = None
        for i, item in enumerate(cases()):
            for row in compare(item, args, Path(temp)):
                if writer is None:
                    writer = csv.DictWriter(f, fieldnames=row.keys())
                    writer.writeheader()
                writer.writerow(row)
            f.flush()
            print(i + 1, item[1]["track"], flush=True)


if __name__ == "__main__":
    main()
