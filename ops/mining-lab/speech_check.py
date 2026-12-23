"""Mandarin and Cantonese *speech*, not a measure of the quality of singing."""

import argparse
import csv
import json
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path

import numpy as np
from pystoi import stoi

from bench import SR, amp, get_jobs, lufs, read, render
from catalog import DATA, speech
from fetch import speech_group


def prepare(args):
    data = [json.loads(s) for s in (DATA / "speech-test.jsonl").read_text().splitlines()]
    if len(data) != 64 or len({r["sha256"] for r in data + speech()}) != 192:
        raise ValueError("Incomplete test catalog or repeated speech recording")
    for lang in ["cmn_hans_cn", "yue_hant_hk"]:
        part = [r for r in data if r["lang"] == lang and r["partition"] == "test"]
        if len(part) != 32:
            raise ValueError(lang)
        speech_group(part, args, "test")
    tracks = [r for r in get_jobs("eval") if r["genre"] == "Instrumental"]
    if len(tracks) != 12:
        raise ValueError("Missing backing tracks")
    # Alternate the relative level independently of the choice of music.
    return [(r, tracks[i % 12], (-6, -2, 2)[(i + i // 12) % 3], i) for i, r in enumerate(data)]


def run(job, programs, data):
    item, track, ratio, i = job
    voice = read(data / item["file"])[: SR * 12]
    start = SR * (1 + i % 13)
    bed = read(data / track["file"])[start : start + len(voice)]
    voice *= amp(-22 + ratio - lufs(voice))
    bed *= amp(-22 - lufs(bed))
    mix = bed + voice
    mix *= min(1, 0.88 / np.max(abs(mix)))
    ref = voice.mean(1, dtype="d")
    result = []
    for name in programs:
        out = render(mix, name).mean(1, dtype="d")
        # The extended reference implementation adds numerical dither.
        np.random.seed(91472 + i)
        a = stoi(ref, out, SR)
        e = stoi(ref, out, SR, extended=True)
        if not np.isfinite(a + e) or a == 1.0e-5 or e == 1.0e-5:
            raise ValueError(f"Invalid STOI fixture {item['file']}")
        result.append(
            dict(
                name=name,
                language=item["lang"],
                track=track["track"],
                ratio=ratio,
                file=item["file"],
                stoi=a,
                estoi=e,
            )
        )
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("programs", nargs="+")
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--out", type=Path, default=Path("results/speech.csv"))
    p.add_argument("--jobs", type=int, default=2)
    p.add_argument("--archives", type=Path)
    p.add_argument("--fetch", action="store_true", help="Download missing FLEURS test clips")
    args = p.parse_args()
    args.verify_only = not args.fetch
    jobs = prepare(args)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with ProcessPoolExecutor(args.jobs) as pool, args.out.open("w", newline="") as f:
        work = partial(run, programs=args.programs, data=args.data)
        for i, rows in enumerate(pool.map(work, jobs)):
            if i == 0:
                w = csv.DictWriter(f, fieldnames=rows[0].keys())
                w.writeheader()
            w.writerows(rows)
            if (i + 1) % 8 == 0:
                f.flush()
                print(i + 1, len(jobs), flush=True)
