"""Paired track comparisons with uncertainty from resampling entire artist clusters."""

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

from bench import get_jobs

METRICS = [
    "ild",
    "ipd",
    "direction",
    "ild2",
    "widthSD",
    "width",
    "narrow",
    "wide",
    "lowWidth",
    "envRms",
    "env95",
    "attack",
    "attackLoss",
    "dPLR",
    "bodyArt",
    "sub",
    "punch",
    "body",
    "box",
    "art",
    "hiss",
    "air",
    "dLU",
    "peak",
    "rt",
]


def bootstrap(v, groups, draws, seed=119251):
    """Percentile CI of the median. Repeated tracks of the same artist stay together."""
    groups = np.asarray(groups)
    v = np.asarray(v, dtype=np.float64)
    if not (v.ndim == 1 and groups.shape == v.shape and np.isfinite(v).all()):
        raise ValueError("Expected paired, finite observations")
    unique, index = np.unique(groups, return_inverse=True)
    if len(unique) < 2:
        return np.nan, np.nan
    rng = np.random.default_rng(seed)
    order = np.argsort(v)
    y = v[order]
    size = len(unique)
    # Each draw contains 'size' artists, but may have a different number
    # of tracks. Both middle observations are used in an even-length draw.
    medians = []
    while draws:
        n = min(draws, 1000)
        weights = rng.multinomial(size, np.full(size, 1 / size), size=n)
        cum = weights[:, index[order]].cumsum(axis=1)
        total = cum[:, -1:]
        low = (cum > (total - 1) // 2).argmax(axis=1)
        high = (cum > total // 2).argmax(axis=1)
        medians.append(0.5 * (y[low] + y[high]))
        draws -= n
    return np.percentile(np.concatenate(medians), [2.5, 97.5])


def summary(d, candidate, draws):
    programs = d.name.unique()
    if candidate not in programs or len(programs) < 2:
        raise ValueError("Need the candidate and at least one comparison")
    info = d[d.name == candidate].set_index("track").sort_index()
    for prog in programs:
        if prog == candidate:
            continue
        prior = d[d.name == prog].set_index("track").sort_index()
        for key in ["artist_id", "genre", "inputLU", "in_width", "duration", "attackCount"]:
            if not prior[key].equals(info[key]):
                raise ValueError(f"Unpaired data for {prog}, {key}")
        for key in METRICS:
            q = pd.concat([prior[key], info[key]], axis=1, keys=["base", "new"]).dropna()
            if q.empty:
                continue
            artist = info.loc[q.index, "artist_id"]
            delta = q["new"] - q["base"]
            lo, hi = bootstrap(delta, artist, draws)
            yield dict(
                reference=prog,
                candidate=candidate,
                metric=key,
                n=len(q),
                artists=artist.nunique(),
                baselineMedian=q["base"].median(),
                candidateMedian=q["new"].median(),
                pairedMedian=delta.median(),
                low95=lo,
                high95=hi,
                lower=sum(delta < 0),
                higher=sum(delta > 0),
                minDelta=delta.min(),
                minTrack=delta.idxmin(),
                maxDelta=delta.max(),
                maxTrack=delta.idxmax(),
            )


def analyze(args):
    d = pd.read_csv(args.tracks, dtype={"artist_id": str})
    fold = d["fold"].unique()
    if len(fold) != 1 or fold[0] not in ("dev", "eval"):
        raise ValueError("Provide a single fold")
    expected = {(r["track"], r["artist_id"], r["genre"]) for r in get_jobs(fold[0])}
    for name, g in d.groupby("name"):
        if len(g) != len(expected) or set(zip(g.track, g.artist_id, g.genre)) != expected:
            raise ValueError(f"Incomplete or inconsistent data for {name}")
    # Negative-infinity-like width values represent mono. Never invent
    # a side channel to make a statistic look wider.
    d["narrow"] = d.width.where(d.in_width.between(-24, -9))
    d["wide"] = d.width.where(d.in_width > -5)
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    paired = pd.DataFrame(summary(d, args.candidate, args.draws))
    paired.to_csv(out / "paired.csv", index=False)
    d.groupby(["name", "genre"])[METRICS].median().to_csv(out / "genre.csv")
    d.groupby("name")[METRICS].quantile([0, 0.05, 0.50, 0.95, 1.0]).to_csv(out / "ranges.csv")
    print("Tracks, artists, seconds, detected attacks per version")
    print(
        d.groupby("name").agg(
            {"track": "nunique", "artist_id": "nunique", "duration": "sum", "attackCount": "sum"}
        )
    )
    print("Median measurements")
    print(d.groupby("name")[METRICS].median().round(4).T)
    print("Paired changes relative to each reference — negative values mean a decrease")
    print(
        paired[
            ["reference", "metric", "n", "artists", "pairedMedian", "low95", "high95", "lower", "higher"]
        ]
        .round(5)
        .to_string(index=False)
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("tracks", type=Path)
    p.add_argument("--candidate", default="v5")
    p.add_argument("--out", type=Path, default=Path("results/summary"))
    p.add_argument("--draws", type=int, default=10000)
    args = p.parse_args()
    if args.draws < 100 or args.draws > 1000000:
        p.error("Use 100 to 1,000,000 bootstrap draws")
    analyze(args)
