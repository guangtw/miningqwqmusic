"""Provenance and fixed splits. Paths are relative to this module, not the cache."""

import json
from pathlib import Path

DATA = Path(__file__).resolve().parent / "data"


def records():
    return [
        json.loads(line)
        for name in ("training.jsonl", "manifest.jsonl")
        for line in (DATA / name).read_text(encoding="utf-8").splitlines()
    ]


def check(rows):
    if len(rows) != 498:
        raise ValueError("Incomplete source catalog")
    for field in ("sha256", "file", "track"):
        values = [r[field] for r in rows if field in r]
        if len(set(values)) != len(values):
            raise ValueError(f"Duplicate {field}")
    for field in ("artist_id", "artist", "singer"):
        train, dev, test = (
            {r[field].strip().casefold() for r in rows if field in r and r["fold"] == fold}
            for fold in ("train", "dev", "eval")
        )
        # Development hearing tests include other works by training singers.
        # The validation selector in fit.py excludes those singers entirely.
        if (train | dev) & test or (field != "singer" and train & dev):
            raise ValueError(f"Contamination in {field}")
    for fold, tracks, voices in [("train", 162, 105), ("dev", 96, 22), ("eval", 96, 17)]:
        group = [r for r in rows if r["fold"] == fold]
        if len(group) != tracks + voices or sum("track" in r for r in group) != tracks:
            raise ValueError(f"Unexpected split size for {fold}")


def speech():
    rows = [json.loads(s) for s in (DATA / "speech.jsonl").read_text(encoding="utf-8").splitlines()]
    langs = {"cmn_hans_cn", "yue_hant_hk", "es_419", "en_us"}
    if (
        len(rows) != 128
        or len({r["sha256"] for r in rows}) != 128
        or any(r["partition"] != "train" or r["lang"] not in langs for r in rows)
        or any(sum(r["lang"] == lang for r in rows) != 32 for lang in langs)
    ):
        raise ValueError("Unexpected FLEURS training partition")
    return rows


def stems(folds):
    rows = [json.loads(s) for s in (DATA / "stems.jsonl").read_text(encoding="utf-8").splitlines()]
    counts = {0: 20, 1: 26, 3: 10, 5: 17, 6: 16}
    if (
        len(rows) != sum(counts.values())
        or len({r["file"] for r in rows}) != len(rows)
        or any(r["fold"] != ("dev" if r["song"] in (3, 5, 6) else "eval") for r in rows)
        or any(sum(r["song"] == song for r in rows) != n for song, n in counts.items())
    ):
        raise ValueError("Unexpected LDQT stem split")
    return [r for r in rows if r["fold"] in folds]
