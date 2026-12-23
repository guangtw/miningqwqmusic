"""Parse and emit the C++ ratio mask's tensor layout. No checkpoint deserialization."""

import re
from pathlib import Path

import numpy as np
from scipy.special import expit


def load_weights(path):
    text = Path(path).read_text(encoding="utf-8")
    layers = []
    d = int(text.split("weights0[")[1].split("]")[0])
    h = int(text.split("weights0[")[1].split("][")[1].split("]")[0])
    if d not in (32, 48, 64) or h not in (24, 32, 48, 64):
        raise ValueError("Unexpected network dimensions")
    for index, (n, m) in enumerate(((d, h), (h, h // 2), (h // 2, 1))):

        def parse(name):
            item = text.split(f"{name}{index}[", 1)[1].split("=", 1)[1].split(";", 1)[0]
            return np.array(
                [float(x) for x in re.findall(r"([+-]?[0-9]+\.[0-9]+e[+-]\d+)f", item)], dtype="f"
            )

        layers.append((parse("weights").reshape(n, m), parse("bias").reshape(m)))
    return layers


def infer(x, layers):
    x = x[..., : layers[0][0].shape[0]]
    for index, (weight, bias) in enumerate(layers):
        x = x @ weight + bias
        if index < 2:
            x = np.maximum(x, 0)
    return expit(np.clip(x[..., 0], -16, 16))


def write_header(path, layers):
    def row(v):
        return "{" + ", ".join(f"{t:.8e}f" for t in v) + "}"

    text = [
        "#pragma once",
        "// 64 inputs, two ReLU layers and a logit. See docs/mining-spatial for training.",
        "namespace mining::voice {",
    ]
    for i, (w, b) in enumerate(layers):
        assert np.isfinite(w).all() and np.isfinite(b).all()
        text.append(f"inline constexpr float weights{i}[{w.shape[0]}][{w.shape[1]}] = {{")
        text.extend("    " + row(r) + "," for r in w)
        text.append("};")
        text.append(f"inline constexpr float bias{i}[{len(b)}] = " + row(b) + ";")
    text.append("} // namespace mining::voice")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(text) + "\n", encoding="utf-8", newline="\n")
    for (a, b), (c, d) in zip(load_weights(path), layers):
        np.testing.assert_array_equal(a, c)
        np.testing.assert_array_equal(b, d)
