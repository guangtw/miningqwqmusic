"""Full-bin validation on mixes excluded from fitting. Lower weighted Brier error is better."""

import argparse
import csv
from pathlib import Path

import numpy as np

from features import labeled, powers
from fit import validation
from model_utils import infer, load_weights


def evaluate(args):
    models = {str(path): load_weights(path) for path in args.headers}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(
            ["singer", "bed", "seed", "case", "model", "mse", "mae", "meanPrediction", "meanTarget"]
        )
        for singer, track, seed, bed, voice in validation(args.data, fold=args.fold):
            if not np.any(voice):
                cases = [("background", bed, voice)]
            else:
                cases = [
                    ("mix", bed, voice),
                    (
                        "mono",
                        bed.mean(1, keepdims=True).repeat(2, 1),
                        voice.mean(1, keepdims=True).repeat(2, 1),
                    ),
                    ("solo", bed * 0, voice),
                ]
            for name, b, v in cases:
                features, target, w = labeled(b, v)
                if w.sum() == 0:
                    raise ValueError(f"Empty fixture {singer}/{track}/{seed}")
                w = w / w.sum()
                x = np.float64(b + v)
                mid = powers(x.mean(1))
                side = powers((x[:, 0] - x[:, 1]) * 0.5)
                dsp = np.maximum(0, 1 - side / (mid + 1e-6))
                estimates = {"center": dsp}
                for key, model in models.items():
                    estimates[key] = infer(features, model)
                for key, estimate in estimates.items():
                    diff = estimate - target
                    writer.writerow(
                        [
                            singer,
                            track,
                            seed,
                            name,
                            key,
                            np.sum(w * diff**2),
                            np.sum(w * abs(diff)),
                            np.sum(w * estimate),
                            np.sum(w * target),
                        ]
                    )
            f.flush()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("headers", type=Path, nargs="+")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("results/masks.csv"))
    p.add_argument("--fold", choices=["dev", "eval"], default="dev")
    evaluate(p.parse_args())
