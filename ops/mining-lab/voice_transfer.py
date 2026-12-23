"""Additional evaluation on new solo recordings and independently annotated real music."""

import csv
from pathlib import Path
from zipfile import ZipFile

import numpy as np
from scipy.stats import rankdata

from archives import archive, audio, jingju, parser
from bench import SR, amp, get_jobs, lufs, read
from features import features, labeled, powers
from model_utils import infer, load_weights


def voices(args):
    with ZipFile(archive(args.archives, "vocadito.zip", args.fetch)) as z:
        for i in range(1, 41):
            name = f"Audio/vocadito_{i}.wav"
            yield "vocadito", name, "", audio(z, name)
    for path, singer in jingju(args.archives, args.fetch):
        yield "jingju", path.name, singer, read(path)


def solo_tests(args, models):
    music = [r for r in get_jobs("dev") if r["genre"] == "Instrumental"]
    n = 6 * SR
    for i, (group, name, person, raw) in enumerate(voices(args)):
        raw = raw[: 75 * SR]
        # Choose windows from input alone, with no reference to predictions.
        start = max(range(0, len(raw) - n + 1, SR), key=lambda j: lufs(raw[j : j + n]))
        x = raw[start : start + n].mean(1, dtype="d")
        rng = np.random.default_rng(910090 + i)
        s = np.zeros_like(x)
        for _ in range(7):
            k = rng.integers(int(0.011 * SR), int(0.047 * SR))
            s[k:] += x[:-k] * rng.normal()
        s *= np.linalg.norm(x) / np.linalg.norm(s)
        r = music[i % len(music)]
        pos = int(rng.integers(1, 21)) * SR
        bed = read(args.data / r["file"])[pos : pos + n]
        bed *= amp(-22 - lufs(bed))
        ratio = (-4, 0, 2)[i % 3]
        for side in [None, -34, -15]:
            diff = s * amp(side) if side else 0.0
            voice = np.column_stack((x + diff, x - diff))
            voice *= amp(-22 + ratio - lufs(voice))
            for case, backing in [("solo", 0 * bed), ("mix", bed)]:
                g = min(1, 0.94 / abs(voice + backing).max())
                z, target, w = labeled(backing * g, voice * g)
                w /= w.sum()
                for key, model in models.items():
                    y = infer(z, model)
                    yield dict(
                        dataset=group,
                        file=name,
                        singer=person,
                        seconds=start / SR,
                        backing=r["track"],
                        ratio=ratio,
                        case=case,
                        side=side if side else "mono",
                        model=key,
                        mse=(w * (y - target) ** 2).sum(),
                        mae=(w * abs(y - target)).sum(),
                        prediction=(w * y).sum(),
                        target=(w * target).sum(),
                    )
        print(group, i + 1, "/ 66", flush=True)


def activity(x, models):
    # Use one data window per 10ms, with the same causal context as the processor.
    # Bound memory by recomputing four seconds of history at each new block.
    for i in range(0, len(x) - 479, 10 * SR):
        a = max(0, i - 4 * SR)
        block = x[a : i + 10 * SR].astype("d")
        skip = (i - a) // 480
        mid = powers(block.mean(1))
        side = powers((block[:, 0] - block[:, 1]) * 0.5)
        z = features(mid, side)
        w = np.sqrt(mid[:, 6:192])
        for key, model in models.items():
            y = infer(z, model)[:, 6:192]
            level = (y * w).sum(1) / np.maximum(1.0e-12, w.sum(1))
            yield key, level[skip:]


def ranking(target, scores):
    # ROC area by average ranks. Average precision from precision at each
    # distinct threshold so a tie cannot benefit from chronological order.
    n = target.sum()
    if not (0 < n < len(target)):
        raise ValueError("Both labels are required")
    auc = (rankdata(scores)[target].sum() - n * (n + 1) / 2) / (n * (len(target) - n))
    k = np.argsort(-scores)
    end = np.r_[np.diff(scores[k]) != 0, True]
    tp = target[k].cumsum()[end]
    prec = tp / np.arange(1, len(k) + 1)[end]
    return auc, (prec * np.diff(tp, prepend=0)).sum() / n


def annotated(args, models):
    with ZipFile(archive(args.archives, "jamando.zip", args.fetch)) as z:
        names = z.read("jamendo/filelists/test").decode().splitlines()
        if len(set(names)) != 16:
            raise ValueError("Bad Jamendo test list")
        for i, name in enumerate(names):
            lab = z.read("jamendo/labels/" + Path(name).stem + ".lab").decode().splitlines()
            x = audio(z, "jamendo/audio/" + name)
            delta = len(x) / SR - float(lab[-1].split()[1])
            # A pair of labels has a duration different from the corresponding
            # recording. Retain only common support and flag for sensitivity.
            x = x[: min(len(x), round(SR * float(lab[-1].split()[1])))]
            cells = len(x) // 4800
            x = x[: cells * 4800]
            t = (np.arange(cells) + 0.5) * 0.1
            tags = np.full(cells, -1)
            for line in lab:
                start, end, tag = line.split()
                if tag not in ["sing", "nosing"]:
                    raise ValueError(line)
                tags[(t >= float(start) + 0.1) & (t < float(end) - 0.1)] = int(tag == "sing")
            valid = (tags >= 0) & (np.mean(x.reshape(cells, -1) ** 2, axis=1) > 1.0e-8)
            target = tags[valid] == 1
            values = {key: [] for key in models}
            for key, level in activity(x, models):
                values[key].append(level)
            for key, levels in values.items():
                y = np.concatenate(levels).reshape(cells, 10).mean(1)[valid]
                roc, ap = ranking(target, y)
                yield dict(
                    track=name,
                    model=key,
                    durationGap=delta,
                    cells=len(y),
                    prevalence=target.mean(),
                    auc=roc,
                    ap=ap,
                    singing=y[target].mean(),
                    backing=y[~target].mean(),
                )
            print(i + 1, len(names), name, flush=True)


if __name__ == "__main__":
    p = parser(__doc__)
    p.add_argument("test", choices=["solo", "activity"])
    p.add_argument("headers", nargs="+", type=Path)
    p.add_argument("--data", type=Path, default=Path("corpus"))
    args = p.parse_args()
    models = {str(h): load_weights(h) for h in args.headers}
    run = solo_tests if args.test == "solo" else annotated
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        for i, row in enumerate(run(args, models)):
            if i == 0:
                w = csv.DictWriter(f, fieldnames=row.keys())
                w.writeheader()
            w.writerow(row)
            if i % 10 == 0:
                f.flush()
