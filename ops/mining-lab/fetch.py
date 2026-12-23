"""Retrieve only the listed public archive members. No extraction of ZIP paths."""

import argparse
import bz2
import concurrent.futures
import hashlib
import re
import struct
import tarfile
import tempfile
import time
import zlib
from pathlib import Path
from urllib.parse import quote

import requests

from catalog import check, records, speech, stems

SOURCES = {
    "fma": "https://os.unil.cloud.switch.ch/fma/fma_small.zip",
    "fma3": "https://os.unil.cloud.switch.ch/fma/fma_large.zip",
    "vocal": "https://zenodo.org/records/1442513/files/VocalSet1-2.zip",
}


FLEURS_REV = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
MAX_SPEECH_RANGE = 40 * 1024**2


def read_range(url, offset, count, archives):
    if archives:
        from urllib.parse import unquote

        with (archives / unquote(url.rsplit("/", 1)[-1])).open("rb") as f:
            f.seek(offset)
            return f.read(count)
    end = offset + count - 1
    header = {"Range": f"bytes={offset}-{end}", "Accept-Encoding": "identity"}
    for attempt in range(4):
        try:
            with requests.get(url, headers=header, timeout=(15, 60), stream=True) as r:
                r.raise_for_status()
                if r.status_code != 206 or not r.headers.get("Content-Range", "").startswith(
                    f"bytes {offset}-{end}/"
                ):
                    raise ValueError("Server did not honor byte range. Use --archives with local ZIPs.")
                data = r.raw.read(count)
                if len(data) != count:
                    raise OSError("Truncated byte range")
                return data
        except (requests.RequestException, OSError):
            if attempt == 3:
                raise
            time.sleep(2**attempt)


def member(r, archives):
    # Offsets refer to local headers, including in the ZIP64 archives. Read
    # a small allowance for the local name and extra fields, not the full ZIP.
    area = r["file"].split("/")[0]
    length, size = r["compressed"], r["bytes"]
    limit = 90_000_000 if area == "van" else 8_000_000
    if not (0 < length < limit and 0 < size < limit and r["offset"] >= 0):
        raise ValueError("Unexpected member size")
    if area == "van":
        if not re.fullmatch(r"[A-Za-z0-9 -]+\.zip", r["zip"]):
            raise ValueError("Invalid LDQT archive")
        url = "https://archive.org/download/LDQT-STEMS/" + quote(r["zip"])
    else:
        url = SOURCES[area]
    buf = read_range(url, r["offset"], length + 2048, archives)
    name_len, extra = struct.unpack_from("<HH", buf, 26)
    method = struct.unpack_from("<H", buf, 8)[0]
    if (
        buf[:4] != b"PK\x03\x04"
        or method != r["method"]
        or buf[30 : 30 + name_len].decode("utf-8") != r["filename"]
    ):
        raise ValueError("ZIP header mismatch. Check the published version of the dataset.")
    start = 30 + name_len + extra
    if method == 12:
        decoder = bz2.BZ2Decompressor()
    elif method == 8:
        decoder = zlib.decompressobj(-15)
    else:
        raise ValueError(f"Unexpected compression {method}")
    data = decoder.decompress(buf[start : start + length], size + 1)
    if not decoder.eof or len(data) != size or hashlib.sha256(data).hexdigest() != r["sha256"]:
        raise ValueError(f"Source verification failed for {r['filename']}")
    return data


def fetch(r, args):
    name = r["file"]
    if not re.fullmatch(r"(?:(?:fma|fma3|vocal)/[a-z0-9_-]+|van/[01356]/[0-9]+)\.(wav|mp3)", name):
        raise ValueError(f"Unexpected cache path {name}")
    path = args.data / name
    if not verified(path, r, args):
        store(path, member(r, args.archives))


def verified(path, r, args):
    if path.exists():
        with path.open("rb") as f:
            if (
                path.stat().st_size != r["bytes"]
                or hashlib.file_digest(f, "sha256").hexdigest() != r["sha256"]
            ):
                raise ValueError(f"Existing file differs. Move it aside and retry: {path}")
        return True
    if args.verify_only:
        raise FileNotFoundError(path)
    return False


def store(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        f.write(data)
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def speech_group(entries, args, split="train"):
    # Only read the first portion of one TAR at a time. Match the
    # committed file names and hashes, never select by order on re-download.
    lang = entries[0]["lang"]
    if split not in ("train", "test") or lang not in ("cmn_hans_cn", "yue_hant_hk", "es_419", "en_us"):
        raise ValueError("Unknown speech partition")
    pending = {}
    for r in entries:
        path = r["file"]
        if (
            not re.fullmatch(rf"speech/{lang}/{split}/[0-9]+\.wav", path)
            or r["filename"] != split + "/" + Path(path).name
            or not 0 < r["bytes"] <= 4_000_000
        ):
            raise ValueError(f"Unexpected FLEURS member {path}")
        if not verified(args.data / path, r, args):
            pending[r["filename"]] = r
    if not pending:
        return
    if args.archives:
        stream = (args.archives / "fleurs" / lang / "audio" / f"{split}.tar.gz").open("rb")
    else:
        import io

        url = (
            f"https://huggingface.co/datasets/google/fleurs/resolve/{FLEURS_REV}/"
            f"data/{lang}/audio/{split}.tar.gz"
        )
        stream = io.BytesIO(read_range(url, 0, MAX_SPEECH_RANGE, None))
    with stream, tarfile.open(fileobj=stream, mode="r|gz") as archive:
        for member in archive:
            if not member.isfile() or member.name not in pending:
                continue
            r = pending.pop(member.name)
            if r["bytes"] != member.size:
                raise ValueError(f"Bad TAR length: {member.name}")
            data = archive.extractfile(member).read()
            if hashlib.sha256(data).hexdigest() != r["sha256"]:
                raise ValueError(f"Bad FLEURS digest: {member.name}")
            store(args.data / r["file"], data)
            if not pending:
                return
    raise ValueError(f"Missing {len(pending)} FLEURS members from {lang}")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--fold", choices=["train", "dev", "eval"], nargs="+", default=["train", "dev"])
    p.add_argument("--data", type=Path, default=Path("corpus"))
    p.add_argument("--archives", type=Path, help="Directory containing local ZIP files")
    p.add_argument(
        "--stems",
        action="store_true",
        help="Only the optional LDQT multitracks; specify --fold dev or eval",
    )
    p.add_argument("--verify-only", action="store_true")
    p.add_argument("--workers", type=int, choices=[1, 2, 3, 4], default=2)
    args = p.parse_args()
    rows = records()
    check(rows)
    if args.stems and "train" in args.fold:
        p.error("LDQT has no training tracks. Use --stems --fold dev or --stems --fold eval")
    selected = stems(args.fold) if args.stems else [r for r in rows if r["fold"] in args.fold]
    print(
        f"{len(selected)} files, at most {sum(r['compressed'] + 2048 for r in selected) / 1e6:.1f} MB before retries"
    )
    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        for i, _ in enumerate(pool.map(lambda r: fetch(r, args), selected), 1):
            if i % 25 == 0 or i == len(selected):
                print("Verified", i, "/", len(selected), flush=True)

    if "train" in args.fold:
        spoken = speech()
        for lang in sorted({r["lang"] for r in spoken}):
            speech_group([r for r in spoken if r["lang"] == lang], args)
            print("Verified", lang, "FLEURS", flush=True)


if __name__ == "__main__":
    main()
