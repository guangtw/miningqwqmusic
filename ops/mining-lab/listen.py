"""Create a portable, network-free blind comparison and level-matched mobile WAV."""

import argparse
import base64
import json
import secrets
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy import signal

from bench import SR, amp, get_jobs, lufs, read, render, truepeak
from catalog import stems
from stems import NAMES, select

CC = "https://creativecommons.org/licenses/by/4.0/"
PROGRAMS = {
    "dry": "原始输入",
    "v3": "Mining v3",
    "v4": "Mining v4",
    "v5": "Mining v5",
    "candidate": "本地候选",
    "rule": "关闭人声模型",
    "tone": "仅音色和峰值保护",
    "external": "外部对照",
}


def demo(data):
    # Use only openly licensed development music. No rendered outcomes
    # are consulted when choosing the excerpts.
    t, b, v = next(x for x in select(5, stems(["dev"]), data) if x[0] == 72)
    yield (
        dict(
            title=NAMES[5],
            artist="Van Klimen",
            source="https://archive.org/details/LDQT-STEMS",
            license=CC,
            notes=f"LDQT STEMS · 自混主唱与伴奏 · {t}–{t + 12} 秒",
        ),
        b + v,
        None,
        0,
    )
    for number in [148216, 72075, 133838]:
        r = next(r for r in get_jobs() if r["track"] == number)
        if r["license_url"].replace("http:", "https:") != CC:
            raise ValueError(f"Check license of track {number}")
        x = read(data / r["file"])
        yield (
            dict(
                title=r["title"],
                artist=r["artist"],
                source=r["url"].replace("http:", "https:"),
                license=CC,
                notes=f"FMA {number} · 8–20 秒",
            ),
            x[: 20 * SR],
            None,
            8 * SR,
        )


def align(x, y, start, length):
    """Only correct a constant integer delay. Reject unrelated, drifting or inverted material."""
    lo = max(0, start - 2 * SR)
    end = start + length
    region = y[lo : end + 2 * SR]
    if len(x) < end or len(region) < length:
        raise ValueError("Not enough overlapping audio. Move the excerpt inward.")

    # Sum stereo correlations, preserving anti-phase content and channel order.
    def best(a, b):
        a, b = a.astype("d"), b.astype("d")
        c = sum(signal.correlate(b[:, i], a[:, i], mode="valid", method="fft") for i in range(2))
        power = np.r_[0.0, np.cumsum(np.sum(b * b, axis=1))]
        norm = np.sqrt(np.sum(a * a) * np.maximum(power[len(a) :] - power[: -len(a)], 1.0e-18))
        coef = c / np.maximum(norm, 1.0e-18)
        pos = int(np.argmax(coef))
        return pos, float(coef[pos])

    ref = x[start:end]
    offset, score = best(ref, region)
    if score < 0.65:
        raise ValueError(f"Unreliable stereo alignment ({score:.3f}). Use the same master and speed.")
    for i in [0, len(ref) // 2, len(ref) - SR]:
        clip = ref[i : i + SR]
        if np.mean(clip**2) < 1.0e-3 * np.mean(ref**2):
            continue
        a = max(0, offset + i - 2400)
        b = offset + i + SR + 2400
        pos, local = best(clip, region[a:b])
        if local < 0.5 or abs(pos + a - offset - i) > 2:
            raise ValueError("Check edits, time drift, channel order or different masters.")
    print("External shift in samples", lo + offset - start, "correlation", round(score, 4))
    return region[offset : offset + length]


def local(args):
    for i, path in enumerate(args.input):
        x = read(path)
        start, length = round(args.start * SR), round(args.seconds * SR)
        if start + length > len(x):
            raise ValueError(f"Clip exceeds input duration for {path.name}")
        y = None
        if args.external:
            y = align(x, read(args.external[i]), start, length)
        yield (
            dict(title=f"片段 {i + 1:02d}", artist="本地录音", notes="请遵循录音授权范围"),
            x[: start + length],
            y,
            start,
        )


def level_pair(pair):
    # A common fade and independent *constant* gains. Never normalize
    # individual frames. Leave extra peak headroom on every comparison.
    x, y = pair
    if x.shape != y.shape or x.shape[1] != 2:
        raise ValueError("Align the excerpts before comparing")
    fade = np.sin(np.linspace(0, np.pi / 2, SR // 40))[:, None] ** 2
    pair = [z.astype("d") for z in pair]
    for z in pair:
        z[: len(fade)] *= fade
        z[-len(fade) :] *= fade[::-1]
    levels = np.array([lufs(z) for z in pair])
    if not np.isfinite(levels).all():
        raise ValueError("Below the absolute loudness gate")
    peaks = np.array([truepeak(z) for z in pair])
    target = min(-18.0, np.min(levels - peaks) - 2.1)
    # The absolute BS.1770 gate may move after the level change.
    gains = target - levels
    for _ in range(3):
        for i, z in enumerate(pair):
            gains[i] += target - lufs(z * amp(gains[i]))
    q = [np.rint(z * amp(g) * 2**23).astype("<i4") for z, g in zip(pair, gains)]
    matched = [z.astype("d") / 2**23 for z in q]
    levels = [lufs(z) for z in matched]
    peaks = [truepeak(z) for z in matched]
    if not np.isfinite(levels + peaks).all() or max(peaks) > -2 or abs(levels[0] - levels[1]) > 0.05:
        raise ValueError("Cannot match reliably. Choose an excerpt with less silence.")
    meta = [
        dict(lufs=round(l, 4), peak=round(p, 4), gain=round(g, 4)) for l, p, g in zip(levels, peaks, gains)
    ]
    return q, meta


def waveform(pair):
    # The same overview for both versions and X. Never show a change of
    # waveform, spectrum, meter, latency, etc. that would disclose X.
    power = sum((x.astype(float) / 2**23) ** 2 for x in pair).mean(1)
    bars = np.array([np.sqrt(a.mean()) for a in np.array_split(power, 90)])
    return np.round(np.maximum(0.055, (bars / bars.max()) ** 1.28), 4).tolist()


def build(args):
    keys = args.programs
    names = [PROGRAMS[k] for k in keys]
    meta = []
    labels = []
    sounds = []
    wav = []
    clips = local(args) if args.input else demo(args.data)
    for i, (info, x, other, start) in enumerate(clips):
        pair = [other if k == "external" else render(x, k)[start:] for k in keys]
        q, levels = level_pair(pair)
        info.update(levels=levels, frames=len(q[0]), bars=waveform(q))
        meta.append(info)
        print(info["title"], levels, flush=True)
        first = secrets.randbelow(2)
        labels.append(f"{i + 1:02d}  {info['title']}    A = {names[first]}    B = {names[1 - first]}")
        for j, a in enumerate(q):
            raw = a.view("u1").reshape(-1, 4)[:, :3].tobytes()
            sounds.append(
                f'<script type="application/octet-stream" id="pcm-{i}-{j}">'
                + base64.b64encode(raw).decode("ascii")
                + "</script>"
            )
        for j in [first, 1 - first]:
            wav.append(q[j] << 8)
            gap = 0.45 if j == first else 1.65
            wav.append(np.zeros((round(gap * SR), 2), dtype="<i4"))
    # The mobile sequence has a separate blind key. The HTML reshuffles on every open.
    args.out.mkdir(parents=True, exist_ok=True)
    sf.write(args.out / "mobile.wav", np.concatenate(wav[:-1]), SR, subtype="PCM_24")
    credits = "\n\n".join(
        " · ".join([m["artist"], m["title"], m["notes"]])
        + "\n"
        + m.get("source", "")
        + "\n"
        + m.get("license", "")
        for m in meta
    )
    notes = (
        "修改包括节选、48 kHz 转换（如需要）、版本处理、淡入淡出和固定增益匹配。无版权转让或原作者背书。"
    )
    (args.out / "credits.txt").write_text(credits + "\n\n" + notes + "\n", encoding="utf8")
    (args.out / "mobile-key.txt").write_text(
        "仅适用于同目录的 mobile.wav。网页每次打开都会另行随机。\n\n" + "\n".join(labels) + "\n",
        encoding="utf8",
    )
    params = dict(names=names, clips=meta, notes=notes)
    settings = json.dumps(params, ensure_ascii=True, separators=(",", ":"), allow_nan=False).replace(
        "<", r"\u003c"
    )
    template = Path(__file__).with_name("listen.html").read_text(encoding="utf8")
    if template.count("/*SETTINGS*/") != 1 or template.count("<!--SOUNDS-->") != 1:
        raise ValueError("Unexpected listening template")
    html = template.replace("/*SETTINGS*/", settings).replace("<!--SOUNDS-->", "\n".join(sounds))
    (args.out / "listen.html").write_text(html, encoding="utf8")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument(
        "--input", nargs="+", type=Path, help="1–8 local licensed audio files, replacing the demo"
    )
    p.add_argument("--external", nargs="+", type=Path, help="Matching authorized exports, in input order")
    p.add_argument("--programs", nargs=2, choices=PROGRAMS, default=["v4", "v5"])
    p.add_argument("--start", type=float, default=0)
    p.add_argument("--seconds", type=float, default=12)
    p.add_argument("--out", type=Path, default=Path("auditions/pair"))
    args = p.parse_args()
    if args.programs[0] == args.programs[1]:
        p.error("Choose two different versions")
    if (args.external is not None) != ("external" in args.programs) or (
        args.external and len(args.external) != len(args.input or [])
    ):
        p.error("Supply one --external export per --input and use --programs external v5")
    if not 0 <= args.start or not 4 <= args.seconds <= 24 or len(args.input or []) > 8:
        p.error("Use at most eight files, a nonnegative start and 4–24 seconds per excerpt")
    build(args)
