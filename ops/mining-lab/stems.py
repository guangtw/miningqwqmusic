"""Independent stress test on the CC BY 4.0 LDQT multitracks by Van Klimen."""

import argparse
import csv
from contextlib import ExitStack
from pathlib import Path

import numpy as np
import soundfile as sf

from bench import SR, amp, db, lufs
from catalog import stems
from features import labeled
from model_utils import infer, load_weights
from vocals import projection

LEAD = {0: {72, 80}, 1: {103}, 3: {40}, 5: {67}, 6: {49}}
# Exclude backing vocals, vocoders and a near-duplicate arpeggio (5/9).
EXCLUDE = {0: {64, 68, 76}, 1: {63, 95}, 3: {25, 36}, 5: {9}, 6: {9, 13, 29, 45}}
NAMES = {0: "ARCANGEL", 1: "ACANTILADOS", 3: "CABEZA DE PLATINO", 5: "LOS DIAS", 6: "TRIBUTANDO"}


def windows(song, rows, data, align_ends=False):
    # Reproduce the original lexical ordering of local file names for deterministic float32 sums.
    group = sorted(
        (r for r in rows if r["song"] == song and r["member"] not in EXCLUDE[song]), key=lambda r: r["file"]
    )
    with ExitStack() as stack:
        tracks = {r["member"]: stack.enter_context(sf.SoundFile(data / r["file"])) for r in group}
        if not LEAD[song].issubset(tracks) or not all(
            f.channels == 2 and f.samplerate == SR for f in tracks.values()
        ):
            raise ValueError("Bad multitrack format")
        lengths = {f.frames for f in tracks.values()}
        # ARCANGEL vocals have one measure less than the backing. Assume
        # a common origin and use only the overlap, with no time stretching.
        if not (len(lengths) == 1 or (song == 0 and lengths == {14031880, 13945264})):
            raise ValueError(f"Unexpected stem lengths {lengths}")
        if align_ends:
            for f in tracks.values():
                f.seek(f.frames - min(lengths))
        n = SR * 12
        for t in range(0, min(lengths) // SR - 12, 12):
            voice = np.zeros((n, 2), dtype="f")
            bed = np.zeros_like(voice)
            for k, f in tracks.items():
                dest = voice if k in LEAD[song] else bed
                dest += f.read(n, dtype="f")
            yield t, bed, voice


def select(song, rows, data, align_ends=False):
    # One active window from each third of the usable blocks, ranked
    # solely by the input levels. Never query a model to choose excerpts.
    scores = []
    for t, b, v in windows(song, rows, data):
        lv, lb = lufs(v), lufs(b)
        if not np.isfinite(lv + lb):
            continue
        rank = min(lv + 2, lb) - 0.55 * abs(lv - lb + 3)
        gain = min(0.95 / max(1e-5, abs(v + b).max(), abs(v - b).max()), amp(-16 - lufs(v + b)))
        scores.append((t, rank, gain))
    if len(scores) < 3:
        raise ValueError(f"Insufficient active blocks on {song}")
    best = {
        int(t): gain
        for t, _, gain in [
            max(group, key=lambda line: line[1]) for group in np.array_split(np.array(scores), 3)
        ]
    }
    # Keep exactly the same vocal windows in the alternative alignment.
    for t, b, v in windows(song, rows, data, align_ends):
        if t in best:
            if align_ends:
                best[t] = min(0.95 / max(1e-5, abs(v + b).max(), abs(v - b).max()), amp(-16 - lufs(v + b)))
            yield t, b * best[t], v * best[t]


def errors(bed, voice, models):
    for name, v, b in [("lead", voice, bed), ("minus", 0 * voice, bed), ("solo", voice, 0 * bed)]:
        x, t, w = labeled(b, v)
        if w.sum() == 0:
            raise ValueError("Empty window")
        w = w / w.sum()
        for key, model in models.items():
            pred = infer(x, model)
            err = pred - t
            yield [name, key, np.sum(w * err**2), np.sum(w * abs(err)), np.sum(w * pred), np.sum(w * t)]


def main(args):
    rows = stems([args.fold])
    folder = Path(__file__).resolve().parent / "bin"
    models = {
        n: load_weights(folder / n / "VoiceWeights.h")
        for n in args.programs
        if n not in ("dry", "tone", "rule")
    }
    args.out.mkdir(parents=True, exist_ok=True)
    with (
        (args.out / "stem-mask.csv").open("w", newline="") as m,
        (args.out / "stem-audio.csv").open("w", newline="") as a,
    ):
        masks = csv.writer(m)
        masks.writerow(["song", "sec", "case", "model", "mse", "mae", "meanPrediction", "meanTarget"])
        audio = None
        for i in sorted({r["song"] for r in rows}):
            if args.align_ends and i != 0:
                continue
            for t, b, v in select(i, rows, args.data, args.align_ends):
                print("LDQT", NAMES[i], t, flush=True)
                for row in errors(b, v, models):
                    masks.writerow([i, t, *row])
                # The lead may itself be stereo, so keep
                # the input side level separately from the mono-fixture metric.
                for row in projection(b, v, args.programs, i, "LDQT", str(t), lufs(v) - lufs(b)):
                    row.pop("sideLeak")
                    row["inputLeadSideDb"] = db(np.mean((v[:, 0] - v[:, 1]) ** 2)) - db(
                        np.mean((v[:, 0] + v[:, 1]) ** 2)
                    )
                    if not audio:
                        audio = csv.DictWriter(a, fieldnames=row.keys())
                        audio.writeheader()
                    audio.writerow(row)
                a.flush()
                m.flush()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("programs", nargs="+")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--fold", choices=["dev", "eval"], default="dev")
    p.add_argument("--out", type=Path, default=Path("results/stems"))
    p.add_argument("--align-ends", action="store_true", help="Sensitivity test on ARCANGEL alone")
    args = p.parse_args()
    if args.align_ends and args.fold != "eval":
        p.error("Only ARCANGEL (eval) needs an alternate alignment")
    main(args)
