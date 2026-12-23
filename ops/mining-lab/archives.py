"""Optional *evaluation-only* music archives. Never extract filesystem paths from ZIPs."""

import argparse
import hashlib
import io
import json
import re
import struct
import zlib
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr

from bench import SR
from catalog import DATA
from fetch import read_range, store

# Record IDs are fixed releases. Sizes include the ZIP directory.
FILES = {
    "vocadito.zip": (5578807, 58492257, "e0d6b99d3f9c594afe5ae5c4d7bdacebe569e53b809e90b89d1c771c4f9990e3"),
    "jamando.zip": (2585988, 327156782, "59882337c24908d53f15d371994cd25d69199fb120622c41cf71fbe798375e03"),
    "masters_stereo.zip": (
        19683001,
        339528043,
        "15a4f1bf427a5e961620b2ad6c066ae7d11df940465abf2b5ec17f03af3fa088",
    ),
    "stems_mixed.zip": (
        19683001,
        4959457891,
        "c7967ecb0b5328a26ee70d7b834754de5d89f10ef9abdb556f9d84b752c12bf2",
    ),
}


def check(path, size, digest):
    with path.open("rb") as f:
        if path.stat().st_size != size or hashlib.file_digest(f, "sha256").hexdigest() != digest:
            raise ValueError(f"Bad archive or recording: {path}")


def archive(root, name, fetch):
    record, size, digest = FILES[name]
    path = root / name
    if not path.exists() and fetch:
        url = f"https://zenodo.org/records/{record}/files/{name}"
        root.mkdir(parents=True, exist_ok=True)
        partial = path.with_suffix(".partial")
        # Resume only at the last contiguous position. Verify the complete
        # contents before installing anything. Existing archives are read-only.
        with partial.open("ab") as f:
            while f.tell() < size:
                n = min(48_000_000, size - f.tell())
                f.write(read_range(url, f.tell(), n, None))
                print(name, f.tell(), "/", size, flush=True)
        check(partial, size, digest)
        partial.replace(path)
    else:
        check(path, size, digest)
    return path


def jingju(root, fetch):
    # JaCRC recordings-info.csv. Omit commercial sources and SVAD; those
    # have different rights. Choose the two shortest files per artist.
    records = [json.loads(r) for r in (DATA / "jing.jsonl").read_text().splitlines()]
    if len(records) != 26 or len({r["sha256"] for r in records}) != 26:
        raise ValueError("Missing jingju excerpts")
    for rec in records:
        name = rec["filename"]
        if rec["source"] not in ("NACTA", "USTB", "Renmin", "UPF", "London") or not re.fullmatch(
            r"JaCRC-recordings/[A-Za-z0-9_ -]+\.wav", name
        ):
            raise ValueError(name)
        path = root / "jing" / Path(name).name
        size = rec["bytes"]
        if not path.exists() and fetch:
            url = "https://zenodo.org/records/6536490/files/JaCRC-recordings.zip"
            n = rec["compressed"]
            if not (0 < n < 200_000_000 and 0 < size < 200_000_000):
                raise ValueError(name)
            buf = read_range(url, rec["offset"], n + 512, None)
            length, extra = struct.unpack_from("<HH", buf, 26)
            start = 30 + length + extra
            if buf[:4] != b"PK\x03\x04" or buf[30 : 30 + length].decode() != name or buf[8:10] != b"\x08\x00":
                raise ValueError("Bad JaCRC header")
            decoder = zlib.decompressobj(-15)
            raw = decoder.decompress(buf[start : start + n], size + 1)
            if not decoder.eof or len(raw) != size or hashlib.sha256(raw).hexdigest() != rec["sha256"]:
                raise ValueError(name)
            store(path, raw)
        check(path, size, rec["sha256"])
        yield path, rec["singer"]


def audio(z, name):
    if z.getinfo(name).file_size > 150_000_000:
        raise ValueError(name)
    x, sr = sf.read(io.BytesIO(z.read(name)), dtype="float32", always_2d=True)
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    if x.shape[1] != 2 or not np.isfinite(x).all():
        raise ValueError(name)
    return x if sr == SR else soxr.resample(x, sr, SR, quality="VHQ")


def parser(text):
    p = argparse.ArgumentParser(description=text)
    p.add_argument("--archives", type=Path, default=Path("corpus/extra"))
    p.add_argument("--fetch", action="store_true", help="Fetch missing archives from Zenodo")
    p.add_argument("--out", type=Path, required=True)
    return p
