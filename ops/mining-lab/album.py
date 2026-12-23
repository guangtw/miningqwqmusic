"""AlbumDB. Study the ten released stereo masters separately from the mixed wet stems."""

import csv
import io
import time
from contextlib import ExitStack
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import soundfile as sf
import soxr

from archives import archive, audio, parser
from bench import SR, amp, lufs, render, stats, truepeak
from model_utils import load_weights
from stems import errors
from vocals import projection


class Table:
    def __init__(self, f):
        self.f = f
        self.writer = None

    def add(self, row):
        if self.writer is None:
            self.writer = csv.DictWriter(self.f, fieldnames=row.keys())
            self.writer.writeheader()
        self.writer.writerow(row)
        self.f.flush()


def masters(args, stack):
    z = stack.enter_context(ZipFile(archive(args.archives, "masters_stereo.zip", args.fetch)))
    songs = sorted(n for n in z.namelist() if n.endswith(".wav"))
    if len(songs) != 10:
        raise ValueError("Unexpected album track count")
    whole = Table(stack.enter_context((args.out / "master.csv").open("w", newline="")))
    blocks = Table(stack.enter_context((args.out / "master-blocks.csv").open("w", newline="")))
    for i, name in enumerate(songs, 1):
        print(i, name, flush=True)
        x = audio(z, name)
        input_level = lufs(x)
        input_peak = truepeak(x)
        for version in args.programs:
            # Preserve history for the whole song. Only the analysis is
            # divided into windows to keep the FFT working set bounded.
            start = time.monotonic()
            y = render(x, version)
            rt = (time.monotonic() - start) / (len(y) / SR)
            whole.add(
                dict(
                    song=i,
                    name=version,
                    seconds=len(x) / SR,
                    rt=rt,
                    inputLU=input_level,
                    peakIn=input_peak,
                    dLU=lufs(y) - input_level,
                    peak=truepeak(y),
                )
            )
            step = 30 * SR
            for k in range(0, len(y), step):
                a, b = x[k : k + step], y[k : k + step]
                if len(a) < SR or not np.isfinite(lufs(a) + lufs(b)):
                    continue
                blocks.add(dict(song=i, name=version, sec=k / SR, seconds=len(a) / SR, **stats(a, b)))


def seek(args, stack):
    # Use the 24 s preroll and phase in session-mining.ts. The extra five
    # seconds of read-ahead in that file precede the requested frame. Compare
    # from the beginning of the returned window, where history differs most.
    z = stack.enter_context(ZipFile(archive(args.archives, "masters_stereo.zip", args.fetch)))
    songs = sorted(n for n in z.namelist() if n.endswith(".wav"))
    if len(songs) != 10:
        raise ValueError("Unexpected album track count")
    data = Table(stack.enter_context((args.out / "seek.csv").open("w", newline="")))
    phase = 211200
    for i, name in enumerate(songs, 1):
        x = audio(z, name)
        first = int(len(x) * 0.64) + 137
        start = ((first - 24 * SR) // phase) * phase
        end = first + 7 * SR
        if start <= 0 or end > len(x):
            raise ValueError("Not enough history or audio following a seek")
        for version in args.programs:
            a = render(x[:end], version)[first:]
            b = render(x[start:end], version)[first - start :]
            steps = (a.astype("d") - b) * 2**23
            peak = float(np.max(np.abs(steps)))
            data.add(
                dict(
                    song=i,
                    name=version,
                    first=first,
                    start=start,
                    preroll=(first - start) / SR,
                    peakSteps=peak,
                    changed=np.count_nonzero(steps),
                    rmsSteps=np.sqrt(np.mean(steps**2)),
                )
            )
            print(i, version, peak, flush=True)
            if peak > 4:
                raise ValueError("Exceeded the existing PCM24 cold-seek tolerance")


def mix(z, files):
    # Supply the artist's mixed levels. Sum before resampling. Group doubles
    # with the lead. Exclude harmony, backing-vocal and separate outro stems.
    tracks = {}
    for path in sorted(files):
        name = Path(path).name
        if name.startswith("vox_lead"):
            group = "lead"
        elif name.startswith("vox_"):
            continue
        else:
            group = "music"
        if z.getinfo(path).file_size > 150_000_000:
            raise ValueError(path)
        x, fs = sf.read(io.BytesIO(z.read(path)), dtype="float32", always_2d=True)
        if fs != 44100 or x.shape[1] != 2 or not np.isfinite(x).all():
            raise ValueError(path)
        if group in tracks:
            tracks[group] += x
        else:
            tracks[group] = x
    if tracks["lead"].shape != tracks["music"].shape:
        raise ValueError("Misaligned stems")
    return [soxr.resample(tracks[k], 44100, SR, quality="VHQ") for k in ("music", "lead")]


def windows(b, v):
    n = 10 * SR
    scores = []
    for k in range(0, len(v) - n + 1, n):
        a = b[k : k + n]
        x = v[k : k + n]
        lv, lb = lufs(x), lufs(a)
        if np.isfinite(lv + lb):
            scores.append((k, min(lv + 2, lb) - 0.55 * abs(lv - lb + 3)))
    if len(scores) < 3:
        raise ValueError("Need at least three active windows")
    for third in np.array_split(np.array(scores), 3):
        k = int(max(third, key=lambda row: row[1])[0])
        a = b[k : k + n]
        x = v[k : k + n]
        g = min(0.95 / max(abs(a + x).max(), abs(a - x).max()), amp(-16 - lufs(a + x)))
        yield k // SR, a * g, x * g


def multitrack(args, stack):
    z = stack.enter_context(ZipFile(archive(args.archives, "stems_mixed.zip", args.fetch)))
    models = {
        name: load_weights(Path(__file__).resolve().parent / "bin" / name / "VoiceWeights.h")
        for name in args.programs
        if name not in ["dry", "rule", "tone"]
    }
    masks = Table(stack.enter_context((args.out / "masks.csv").open("w", newline="")))
    sound = Table(stack.enter_context((args.out / "audio.csv").open("w", newline="")))
    for i in range(1, 11):
        files = [n for n in z.namelist() if n.startswith(f"stems_mixed/{i:02d} ") and n.endswith(".wav")]
        if not any(n.endswith("/vox_lead.wav") for n in files):
            raise ValueError(f"Missing lead in song {i}")
        for t, b, v in windows(*mix(z, files)):
            print("Song", i, "second", t, flush=True)
            for case, key, mse, mae, mean, target in errors(b, v, models):
                masks.add(
                    dict(
                        song=i,
                        sec=t,
                        case=case,
                        model=key,
                        mse=mse,
                        mae=mae,
                        prediction=mean,
                        target=target,
                    )
                )
            for row in projection(b, v, args.programs, i, "AlbumDB", str(t), lufs(v) - lufs(b)):
                # The vocal already has stereo information. A mono leakage
                # score would not have a valid interpretation here.
                row.pop("sideLeak")
                sound.add(row)


if __name__ == "__main__":
    p = parser(__doc__)
    p.add_argument("task", choices=["masters", "stems", "seek"])
    p.add_argument("programs", nargs="+")
    args = p.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        {"masters": masters, "stems": multitrack, "seek": seek}[args.task](args, stack)
