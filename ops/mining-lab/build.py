"""Build isolated audition workers and check the C++ mask against the Python implementation."""

import argparse
import base64
import hashlib
import json
import subprocess
from pathlib import Path

import numpy as np

from features import features, powers
from model_utils import infer, load_weights, write_header

LAB = Path(__file__).resolve().parent
ROOT = LAB.parents[1]
STREAM = ROOT / "ops/mining-stream"
BASELINES = {
    "v3": "b82302d70412eb3e7454102fea784de66e226faa",
    "v4": "3dded56217f9b681b9b4e88de93b79c1e5d0970b",
}
FLAGS = ["g++", "-std=c++17", "-O3", "-march=native", "-ffast-math"]


def git(*args):
    return subprocess.check_output(["git", "-C", ROOT, *args])


def compile_worker(name, header=None):
    path = LAB / "bin" / name
    path.mkdir(parents=True, exist_ok=True)
    if name in BASELINES:
        rev = BASELINES[name]
        folder = rev + ":ops/mining-stream"
        for n in git("ls-tree", "--name-only", folder).decode().splitlines():
            if n.endswith(".h") or n == "stage.cpp":
                (path / n).write_bytes(git("show", folder + "/" + n))
    else:
        for src in [STREAM / "stage.cpp", *STREAM.glob("*.h")]:
            (path / src.name).write_bytes(src.read_bytes())
        weights = path / "VoiceWeights.h"
        if header:
            # Re-emit just the parsed numeric tensors into an isolated directory.
            model = load_weights(header)
            if model[0][0].shape[0] != 64:
                raise ValueError("Candidate needs all 64 features.")
            write_header(weights, model)
        if name == "rule":
            # Turn off the learned gain, retaining the independent center contour.
            model = load_weights(weights)
            for w, b in model:
                w.fill(0)
                b.fill(0)
            model[-1][1].fill(-16)
            write_header(weights, model)
        elif name == "tone":
            # Same trim, linked EQ and limiter. Preserve both alignment delays.
            p = path / "TransientBlend.h"
            s = p.read_text()
            if s.count("recent_.push(x);") != 1:
                raise ValueError("Check the dry control in TransientBlend.h.")
            p.write_text(s.replace("recent_.push(x);", "return x;"))
        else:
            parity(path)
    kernel = (ROOT / "public/audio/mining-kernels.json").read_bytes()
    if (
        hashlib.sha256(kernel).hexdigest()
        != "2c837afa6cd75dc0574f92344847d09112825fe88a5712f3940a8cd799279357"
    ):
        raise ValueError("Unexpected legacy kernel bank")
    (path / "kernels.bin").write_bytes(b"".join(base64.b64decode(v) for v in json.loads(kernel)["48000"]))
    subprocess.run([*FLAGS, path / "stage.cpp", "-o", path / "stage"], check=True)
    print("Built", name, hashlib.sha256((path / "VoiceWeights.h").read_bytes()).hexdigest(), flush=True)


def parity(path):
    exe = path / "probe-mask"
    subprocess.run([*FLAGS, "-I", path, LAB / "probe-mask.cpp", "-o", exe], check=True)
    rng = np.random.default_rng(2541243)
    m = rng.normal(size=96000) * 0.1
    s = rng.normal(size=96000) * 0.04
    tone = np.sin(np.arange(72000) * np.pi * 300 / 48000)
    m = powers(np.r_[np.zeros(4800), m, m, tone, 0.01 * tone])
    s = powers(np.r_[np.zeros(4800), s, s * 0, tone, np.zeros_like(tone)])
    pred = infer(features(m, s), load_weights(path / "VoiceWeights.h"))
    pred[m < 1e-7] = 0
    raw = subprocess.check_output([exe], input=np.stack((m, s), axis=1).astype("<f8").tobytes())
    live = np.frombuffer(raw, "<f8").reshape(m.shape)
    print("Mask values:", pred.size, "max absolute difference:", np.max(abs(live - pred)), flush=True)
    np.testing.assert_allclose(live, pred, atol=3e-5, rtol=2e-5)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--header", type=Path, help="Also build a separate candidate from this trained header")
    p.add_argument("--baselines", action="store_true", help="Requires both historical commits in local git")
    p.add_argument("--controls", action="store_true", help="Also build tone-only and non-learned controls")
    args = p.parse_args()
    compile_worker("v5")
    if args.header:
        compile_worker("candidate", args.header)
    if args.controls:
        compile_worker("rule")
        compile_worker("tone")
    if args.baselines:
        for key in BASELINES:
            compile_worker(key)
