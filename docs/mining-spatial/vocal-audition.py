"""Mining D+ offline audition. Never imported into the live session renderer.

Run node ops/mining-stream/build.mjs first. Requires FFmpeg, NumPy, SciPy,
SoundFile and a sample-aligned float vocal stem at 48 kHz, or PyTorch >=2.6
and Demucs 4.0.1 with its htdemucs_ft vocals checkpoint. No auto-download.
Example: python docs/mining-spatial/vocal-audition.py input.flac out.flac
         --model /models/04573f0d-f3cf25b2.th --device cuda:0
"""

import argparse
import hashlib
import random
import subprocess
from fractions import Fraction
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy import signal
from scipy.ndimage import gaussian_filter1d

R = 48000
VOCAL_SHA256 = "f3cf25b222c4eed7cd49dd8b2c9597d50c18bd154090f7b919cfa5f93cf22c49"


def db(power):
    return 10 * np.log10(1e-18 + power)


def estimate(x, path, device):
    import torch
    from demucs.apply import apply_model
    from demucs.htdemucs import HTDemucs
    from demucs.states import load_model

    if hashlib.sha256(path.read_bytes()).hexdigest() != VOCAL_SHA256:
        raise ValueError("Expected the htdemucs_ft vocal expert 04573f0d-f3cf25b2.th")
    scalar = (
        np._core.multiarray.scalar
        if hasattr(np, "_core")
        else np.core.multiarray.scalar
    )
    with torch.serialization.safe_globals(
        [
            HTDemucs,
            Fraction,
            (scalar, "numpy.core.multiarray.scalar"),
            np.dtype,
            type(np.dtype(np.float64)),
            type(np.dtype(np.float32)),
            type(np.dtype(np.int64)),
        ]
    ):
        data = torch.load(path, map_location="cpu", weights_only=True)
    net = load_model(data).eval().to(device)
    random.seed(3701)
    torch.manual_seed(3701)
    wave = signal.resample_poly(x, 147, 160, axis=0, window=("kaiser", 10))
    with torch.no_grad():
        mix = torch.tensor(wave.T.copy(), device=device)
        ref = mix.mean(0)
        if ref.std() < 1e-7:
            return np.zeros_like(x)
        mix = (mix - ref.mean()) / ref.std()
        out = apply_model(
            net,
            mix[None],
            device=device,
            shifts=2,
            split=True,
            overlap=0.5,
            progress=False,
            num_workers=0,
        )
        v = out[0, net.sources.index("vocals")] * ref.std() + ref.mean()
    return signal.resample_poly(
        v.cpu().numpy().T, 160, 147, axis=0, window=("kaiser", 10)
    )[: len(x)]


# Add a parallel vocal signal to the intact mix. Only the correction
# is filtered. Do not gate the original, or replace it with isolated stems.
def lp(x, hz):
    sos = signal.butter(2, hz, fs=R, output="sos").astype("f")
    return signal.sosfiltfilt(sos, x, axis=0)


def level(x):
    p = np.mean(x[: len(x) // 480 * 480].reshape(-1, 480, 2) ** 2, (1, 2))
    return np.maximum(p, 1e-11)


def interp(g, n):
    u = np.arange(len(g)) * 480 + 239.5
    return np.interp(np.arange(n), u, g).astype("f")[:, None]


def smooth(x, ms):
    return gaussian_filter1d(x, ms / 10, mode="nearest")


def clip01(t):
    a = np.clip(t, 0, 1)
    return a * a * (3 - 2 * a)


def amp(d):
    return 10 ** (d / 20)


def soften_parallel(v, bed, led, top, active, sibilance):
    # A soft, exposed voice can get treble lift twice: from the parallel
    # stem here, then from the stage's soft-lead contour. Measure exposure
    # against the backing track, not against the bass or overall LUFS.
    def treble_power(z):
        return smooth(level(z - lp(z, 7600)), 110)

    gap = db(treble_power(v)) - db(treble_power(bed))
    exposed = clip01((gap - 13) / 15)
    soft = clip01((top - led - 1.5) / 7)
    amount = smooth(exposed * soft * active, 80) * (1 - 0.62 * sibilance)
    # Correct only the added center signal. Broad zero-phase filters keep
    # the correction aligned with the unmodified mix and preserve stereo.
    center = v.mean(axis=1, keepdims=True)
    bell = signal.iirpeak(4350, 1.28, fs=R)
    presence = signal.filtfilt(*bell, center, axis=0).astype("f")
    air = center - lp(center, 8300)
    # Move some of the lost projection back into the vowel rather than
    # turning the entire vocal up again. Bass and sibilance stay independent.
    vowel = lp(center, 2750) - lp(center, 145)
    return (0.48 * presence + 0.50 * air - 0.145 * vowel) * interp(amount, len(v))


def pre(x, v, natural=True):
    n = len(x)
    bed = x - v
    mid = lp(v, 5100) - lp(v, 155)
    low = lp(v, 120)
    edge = v - lp(v, 5680)
    pv = level(mid)
    pa = level(bed - lp(bed, 170))
    top = np.percentile(db(pv), 93)
    led = db(smooth(pv, 90))
    # Lift quieter lines and masked phrases a little more than belts.
    active = clip01((led - max(top - 44, -62)) / 18)
    quiet = clip01((top - led - 2) / 15)
    mask = clip01((db(smooth(pa, 90)) - led + 9) / 16)
    lift = active * (4.05 + 1.1 * quiet + 0.85 * mask)
    lift = smooth(lift, 65)
    sibilance = clip01((db(smooth(level(edge), 12)) - db(smooth(pv, 45)) + 13) / 12)
    sibilance = smooth(sibilance, 14)
    g = interp(amp(lift) - 1, n)
    # Preserve the complete dry consonant. Only draw back its parallel copy.
    parallel = (v - 0.9 * low - 0.67 * edge * interp(sibilance, n)) * g
    if natural:
        parallel -= soften_parallel(v, bed, led, top, active, sibilance) * g
    # Keep the body of the rhythm section, and open up existing stereo
    # ambience preferentially on narrow mixes, avoiding bass widening.
    b = bed - lp(bed, 230)
    side = 0.5 * (b[:, 0:1] - b[:, 1:2])
    share = smooth(level(np.broadcast_to(side, b.shape)), 375) / (
        smooth(level(b), 375) + 1e-8
    )
    width = 1.20 + 2.2 * (1 - clip01((share - 0.08) / 0.26))
    ambience = side * interp(amp(width) - 1, n)
    parallel[:, 0] += ambience[:, 0]
    parallel[:, 1] -= ambience[:, 0]
    parallel += lp(bed, 125) * interp(amp(0.34 * lift) - 1, n)
    # Slow, linked compensation retains verse/chorus contrast.
    y = x + parallel

    def power(z):
        return smooth(level(z), 450)

    delta = db(power(y) + 1e-6) - db(power(x) + 1e-6)
    return y * interp(amp(-0.86 * np.clip(delta, -1.0, 5.0)), n)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--stage-dir",
        type=Path,
        default=Path(__file__).resolve().parents[2] / "ops/mining-stream",
    )
    parser.add_argument("--device", default="cpu")
    parser.add_argument(
        "--original-plus", action="store_true", help="Use the first D+ contour"
    )
    stem = parser.add_mutually_exclusive_group(required=True)
    stem.add_argument("--model", type=Path)
    stem.add_argument("--vocals", type=Path)
    args = parser.parse_args()
    if args.output.suffix.lower() != ".flac" or args.output.exists():
        parser.error("Specify a new .flac output file")
    raw = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-i",
            str(args.source.resolve()),
            "-map",
            "0:a:0",
            "-ac",
            "2",
            "-ar",
            str(R),
            "-f",
            "f32le",
            "pipe:1",
        ]
    )
    mix = np.frombuffer(raw, "<f4").reshape(-1, 2)
    if not R <= len(mix) <= R * 1200 or not np.isfinite(mix).all():
        parser.error("Expected 1 to 1200 seconds of finite stereo samples")
    if args.vocals:
        voice, rate = sf.read(args.vocals, dtype="float32", always_2d=True)
        if rate != R or voice.shape != mix.shape:
            parser.error(
                "The vocal stem must be aligned, stereo, 48 kHz, and the same length"
            )
    else:
        voice = estimate(mix, args.model, args.device)
    if not np.isfinite(voice).all():
        raise ValueError("Non-finite vocal stem")
    enhanced = pre(mix, voice, natural=not args.original_plus)
    if not np.isfinite(enhanced).all():
        raise ValueError("Invalid input for the stereo renderer")
    path = args.stage_dir.resolve()
    pcm = subprocess.run(
        [str(path / "stage"), str(path / "kernels.bin"), str(len(mix)), "--preblended"],
        input=enhanced.astype("<f4", copy=False).tobytes(),
        stdout=subprocess.PIPE,
        check=True,
    ).stdout
    if len(pcm) != len(mix) * 6:
        raise ValueError("Unexpected renderer output length")
    b = np.frombuffer(pcm, np.uint8).reshape(-1, 3).astype(np.int32)
    samples = (b[:, 2] << 24) | (b[:, 1] << 16) | (b[:, 0] << 8)
    with args.output.open("xb") as f:
        sf.write(f, samples.reshape(-1, 2), R, subtype="PCM_24", format="FLAC")


if __name__ == "__main__":
    main()
