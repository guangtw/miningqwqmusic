"""Fit the ratio mask without changing the real-time graph or adding a runtime dependency."""

import argparse
import hashlib
import json
import os
import platform
from importlib.metadata import version
from pathlib import Path

import numpy as np

from catalog import DATA, check, records
from features import fixture, labeled
from model_utils import load_weights, write_header


def validation(data, fold="dev", seconds=4, repeats=4):
    meta = records()
    check(meta)
    people = {r["singer"] for r in meta if r["fold"] == "train" and "singer" in r}
    singers = [r for r in meta if r["fold"] == fold and "singer" in r and r["singer"] not in people]
    tracks = [r for r in meta if r["fold"] == fold and r.get("genre") == "Instrumental"]
    for i, voice in enumerate(singers):
        for j in range(repeats):
            track = tracks[(i + 5 * j) % len(tracks)]
            seed = 78251 + 20 * i + j
            b, v = fixture(data / track["file"], data / voice["file"], seed, seconds)
            yield voice["singer"], track["track"], seed, b, v


def validation_bins(data):
    vals = []
    for person, track, seed, b, v in validation(data):
        features, target, weights = labeled(b, v)
        w = weights.ravel()
        if w.sum() < 1e-6:
            raise ValueError("Empty validation mix")
        sample = np.random.default_rng(seed + 101).choice(w.size, size=8192, p=w / w.sum())
        vals.append(np.column_stack((features.reshape(-1, 64)[sample], target.ravel()[sample])).astype("f"))
    return np.vstack(vals)


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def training_record(args, torch, size, history):
    # Record settings and data hashes locally. Do not copy hostnames, private
    # filesystem paths, user recordings, credentials or contents of the cache.
    info = {
        "environment": {
            "python": platform.python_version(),
            "machine": platform.machine(),
            "torch": torch.__version__,
            **{name: version(name) for name in ("numpy", "soundfile", "soxr", "scipy")},
            "device": args.device,
            "accelerator": torch.cuda.get_device_name() if args.device == "cuda" else None,
            "cuda": torch.version.cuda,
            "tf32": torch.backends.cuda.matmul.allow_tf32,
            "deterministic": torch.are_deterministic_algorithms_enabled(),
        },
        "fit": {k: v for k, v in vars(args).items() if k not in ("data", "bins", "init", "out")},
        "initial_sha256": digest(args.init) if args.init else None,
        "bins": size,
        "matrix_sha256": digest(args.bins),
        "catalog": {k: digest(DATA / k) for k in ("training.jsonl", "speech.jsonl", "manifest.jsonl")},
        "code": {
            k: digest(DATA.parent / k)
            for k in (
                "augment.py",
                "catalog.py",
                "extend.py",
                "features.py",
                "fit.py",
                "model_utils.py",
                "prepare.py",
            )
        },
        "best": min(history, key=lambda v: v["mse"]),
        "weights_sha256": digest(args.out),
        "validation": history,
    }
    path = args.out.with_suffix(".run.json")
    path.write_text(json.dumps(info, allow_nan=False, indent=2) + "\n", encoding="utf-8")
    print("Training record", path, info["weights_sha256"], flush=True)


def train(args):
    if args.out.resolve().is_relative_to(Path(__file__).resolve().parents[1] / "mining-stream"):
        raise ValueError(
            "Keep candidates outside the live processor. Run parity and regression checks first."
        )
    if args.out.suffix != ".h" or (args.init is not None and args.init.resolve() == args.out.resolve()):
        raise ValueError("Write a new .h file, separate from --init")
    if args.threads < 1 or args.epochs < 1 or args.batch < 1 or not np.isfinite(args.lr) or args.lr <= 0:
        raise ValueError("Expected positive training parameters")
    import torch
    from torch import nn

    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device(args.device)
    if device.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable. Check nvidia-smi and the PyTorch wheel, or use --device cpu.")
    print("torch", torch.__version__, "device", device, "training settings", vars(args), flush=True)
    samples = np.load(args.bins, allow_pickle=False)
    if samples.ndim != 2 or samples.shape[1] != 65 or not np.isfinite(samples).all():
        raise ValueError("Malformed training array")
    if samples.dtype != np.float32 or np.any((samples[:, -1] < 0) | (samples[:, -1] > 1)):
        raise ValueError("Bad ratio-mask targets")
    validation_data = validation_bins(args.data)
    # Ablation uses the same data, optimizer, initialization and layer
    # sizes. Zero both the training inputs and their inference weights.
    omit = {"harmonics": slice(48, 54), "texture": slice(54, 64), "extended": slice(48, 64)}.get(args.omit)
    if omit:
        samples[:, omit] = 0
        validation_data[:, omit] = 0
    validation_set = torch.from_numpy(validation_data).to(device)
    train = torch.from_numpy(samples).to(device)
    limit = len(train) if args.bins_per_epoch is None else args.bins_per_epoch
    if limit < 1 or limit > len(train):
        raise ValueError("Expected --bins-per-epoch between 1 and the number of training bins")
    order = None
    if args.order_seed is not None:
        # Decouple shuffling from the number of draws needed to initialize
        # each layer. Useful for paired comparisons of network widths.
        order = torch.Generator(device=device).manual_seed(args.order_seed)
    n = args.width
    model = nn.Sequential(nn.Linear(64, n), nn.ReLU(), nn.Linear(n, n // 2), nn.ReLU(), nn.Linear(n // 2, 1))
    if args.init:
        with torch.no_grad():
            for layer, (w, b) in zip(model[::2], load_weights(args.init)):
                layer.weight.copy_(torch.from_numpy(w.T))
                layer.bias.copy_(torch.from_numpy(b))
    if omit:
        with torch.no_grad():
            model[0].weight[:, omit] = 0
    model.to(device)
    print(
        "Parameters",
        sum(p.numel() for p in model.parameters()),
        "weighted bins",
        len(train),
        "validation bins",
        len(validation_set),
    )
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.002)
    bce = nn.BCEWithLogitsLoss()
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, args.epochs, eta_min=0.0001)
    best = np.inf
    history = []
    for epoch in range(args.epochs + 1):
        if epoch:
            model.train()
            shuffled = torch.randperm(len(train), device=device, generator=order)[:limit]
            for ids in shuffled.split(args.batch):
                batch = train.index_select(0, ids)
                opt.zero_grad(set_to_none=True)
                logits = model(batch[:, :64])[:, 0]
                if args.loss == "mse":
                    train_loss = torch.mean((torch.sigmoid(logits) - batch[:, 64]).square())
                else:
                    train_loss = bce(logits, batch[:, 64])
                train_loss.backward()
                opt.step()
            sched.step()
        model.eval()
        with torch.no_grad():
            logits = model(validation_set[:, :64])[:, 0]
            err = torch.sigmoid(logits) - validation_set[:, 64]
            mae = float(torch.mean(err.abs()))
            mse = float(torch.mean(err.square()))
            print(
                f"{epoch:02d} held-out dev BCE {float(bce(logits, validation_set[:, 64])):.6f} MAE {mae:.6f} MSE {mse:.6f}",
                flush=True,
            )
            if not np.isfinite(mse):
                raise ValueError("Non-finite validation error")
            history.append(
                {"epoch": epoch, "mse": mse, "mae": mae, "bce": float(bce(logits, validation_set[:, 64]))}
            )
            if mse < best:
                best = mse
                weights = [
                    (layer.weight.detach().cpu().numpy().T, layer.bias.detach().cpu().numpy())
                    for layer in model[::2]
                ]
                write_header(args.out, weights)
    print("Best dev MSE", best, "exported to", args.out)
    training_record(args, torch, len(train), history)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--bins", type=Path, default=Path("model/bins.npy"))
    p.add_argument("--init", type=Path)
    p.add_argument("--omit", choices=["harmonics", "texture", "extended"], help="Feature ablation only")
    p.add_argument("--out", type=Path, default=Path("model/VoiceWeights.h"))
    p.add_argument("--width", type=int, choices=[24, 32, 48, 64], default=32)
    p.add_argument("--threads", type=int, default=2)
    p.add_argument("--epochs", type=int, default=21)
    p.add_argument("--batch", type=int, default=8192)
    p.add_argument("--seed", type=int, default=13475)
    p.add_argument("--order-seed", type=int, help="Independent seed for data order in matched runs")
    p.add_argument("--bins-per-epoch", type=int, help="Draw this many bins without replacement per epoch")
    p.add_argument("--loss", choices=["bce", "mse"], default="bce")
    p.add_argument("--lr", type=float, default=0.003)
    p.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    train(p.parse_args())
