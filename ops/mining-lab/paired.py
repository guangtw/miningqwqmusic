"""Controlled small-model comparisons. These data have already been examined."""

import argparse
import itertools
import json
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import pandas as pd

import album
from archives import archive
from catalog import stems
from features import labeled
from fit import digest, validation
from model_utils import infer, load_weights
from stems import select

SEEDS = (13475, 28619, 39103, 57791, 82301)
BUDGET = 4435968
MATRICES = {"core": "bins.npy", "extended": "extended.npy"}


def configurations(full):
    return itertools.product(
        SEEDS if full else SEEDS[:1], ("bce", "mse") if full else ("bce",), MATRICES, (32, 64)
    )


def collect(args):
    """Only reuse completed runs with matching training settings and weight digests."""
    models = {}
    summary = []
    checks = {}
    for seed, loss, data, width in configurations(args.full):
        name = f"{data}-{loss}-{width}-{seed}"
        path = args.folder / (name + ".h")
        record = path.with_suffix(".run.json")
        matrix = args.matrices / MATRICES[data]
        options = dict(
            width=width,
            epochs=21,
            threads=2,
            seed=seed,
            order_seed=1000000 + seed,
            loss=loss,
            bins_per_epoch=BUDGET,
            batch=8192,
            lr=0.003,
            device=args.device,
        )
        if args.task == "train":
            if data not in checks:
                checks[data] = digest(matrix)
            if not record.is_file():
                if path.exists():
                    raise ValueError(f"Move the incomplete run aside before restarting: {path}")
                command = [
                    sys.executable,
                    Path(__file__).with_name("fit.py"),
                    "--data",
                    args.data,
                    "--bins",
                    matrix,
                    "--out",
                    path,
                ]
                for key, value in options.items():
                    command.extend(["--" + key.replace("_", "-"), str(value)])
                subprocess.run(command, check=True)
        info = json.loads(record.read_text(encoding="utf-8"))
        if (
            any(info["fit"].get(k) != v for k, v in options.items())
            or info["fit"]["omit"] is not None
            or info["initial_sha256"] is not None
            or info["weights_sha256"] != digest(path)
            or any(digest(Path(__file__).with_name(k)) != v for k, v in info["code"].items())
            or (data in checks and checks[data] != info["matrix_sha256"])
        ):
            raise ValueError(f"Run differs from declared settings or code: {name}. Use a new folder.")
        checks[data] = info["matrix_sha256"]
        models[name] = load_weights(path)
        summary.append(dict(model=name, data=data, seed=seed, loss=loss, width=width, **info["best"]))
    return models, pd.DataFrame(summary)


def mixtures(args):
    if args.source == "album":
        with ZipFile(archive(args.archives, "stems_mixed.zip", args.fetch)) as z:
            for song in range(1, 11):
                files = [
                    n
                    for n in z.namelist()
                    if n.startswith(f"stems_mixed/{song:02d} ") and n.endswith(".wav")
                ]
                for t, b, v in album.windows(*album.mix(z, files)):
                    yield song, t, b, v
    elif args.source == "ldqt":
        for fold in ("dev", "eval"):
            rows = stems([fold])
            for song in sorted({r["song"] for r in rows}):
                for t, b, v in select(song, rows, args.data):
                    yield song, t, b, v
    else:
        for singer, _, seed, b, v in validation(args.data, fold=args.source):
            yield singer, seed, b, v


def measure(args, models):
    for song, part, bed, voice in mixtures(args):
        print(args.source, song, part, flush=True)
        cases = [("minus", bed, voice * 0)]
        if np.any(voice):
            cases = [("lead", bed, voice), ("solo", bed * 0, voice)]
            if args.source in ("album", "ldqt"):
                cases.append(("minus", bed, voice * 0))
            else:
                cases.append(
                    (
                        "mono",
                        bed.mean(1, keepdims=True).repeat(2, 1),
                        voice.mean(1, keepdims=True).repeat(2, 1),
                    )
                )
        for case, b, v in cases:
            x, target, w = labeled(b, v)
            if not w.sum() > 0:
                raise ValueError("Empty fixture")
            w /= w.sum()
            for key, model in models.items():
                pred = infer(x, model)
                delta = pred - target
                yield dict(
                    model=key,
                    unit=song,
                    part=part,
                    case=case,
                    mse=np.sum(w * delta**2),
                    mae=np.sum(w * abs(delta)),
                    bias=np.sum(w * delta),
                    target=np.sum(w * target),
                )


def compare(args):
    models, settings = collect(args)
    args.out.mkdir(exist_ok=True, parents=True)
    settings.to_csv(args.out / "validation.csv", index=False)
    if args.task == "train":
        return
    scores = pd.DataFrame(measure(args, models))
    scores.to_csv(args.out / f"{args.source}-windows.csv", index=False)
    # Each song (or singer for simulated mixtures) gets one vote. Partition
    # development and evaluation LDQT songs before interpreting them.
    q = (
        scores.groupby(["model", "unit", "case"])
        .mse.mean()
        .reset_index()
        .merge(settings.drop(columns="mse"), validate="many_to_one", on="model")
    )
    if args.source == "ldqt":
        q["source"] = np.where(q.unit.isin([0, 1]), "ldqt-eval", "ldqt-dev")
    else:
        q["source"] = args.source
    keys = ["source", "case", "data", "loss", "width"]
    per_seed = q.groupby(keys + ["seed"]).mse.mean()
    table = per_seed.groupby(keys).agg(["mean", "std", "count"])
    table.to_csv(args.out / f"{args.source}-by-seed.csv")
    print(table.round(6).to_string())
    contrasts = []
    for factor, levels in [("width", (32, 64)), ("data", ("core", "extended")), ("loss", ("bce", "mse"))]:
        if q[factor].nunique() < 2:
            continue
        others = [key for key in keys if key != factor]
        for labels, rows in q.groupby(others):
            t = rows.pivot(index=["unit", "seed"], columns=factor, values="mse")
            diff = t[levels[1]] - t[levels[0]]
            if diff.isna().any():
                raise ValueError("Unpaired observations")
            by_seed, by_unit = diff.groupby("seed").mean(), diff.groupby("unit").mean()
            contrasts.append(
                dict(
                    **dict(zip(others, labels)),
                    factor=factor,
                    after=levels[1],
                    before=levels[0],
                    delta=diff.mean(),
                    seeds=len(by_seed),
                    lowerSeeds=(by_seed < 0).sum(),
                    units=len(by_unit),
                    lowerUnits=(by_unit < 0).sum(),
                )
            )
    pd.DataFrame(contrasts).to_csv(args.out / f"{args.source}-paired.csv", index=False)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("task", choices=["train", "score"])
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--archives", type=Path, default=Path("corpus/extra"))
    p.add_argument("--matrices", type=Path, default=Path("model"))
    p.add_argument("--folder", type=Path, default=Path("model/paired"))
    p.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    p.add_argument("--full", action="store_true", help="All five seeds and both losses (40 fits total)")
    p.add_argument("--out", type=Path, default=Path("results/paired"))
    p.add_argument("--source", choices=["dev", "eval", "ldqt", "album"], default="dev")
    p.add_argument("--fetch", action="store_true", help="Fetch the album stems if absent")
    compare(p.parse_args())
