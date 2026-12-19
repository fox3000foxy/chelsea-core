#!/usr/bin/env python3
"""Audit a platform wheel built by the native-distribution workflow.

Usage: python3 scripts/audit-wheel.py <wheel> [<wheel> ...]

Verifies, for each wheel zip:
  * it contains staged native libraries under ``chelsea_core/_native/``
    (a platform wheel with no natives is the wrong artifact here);
  * no model weights or cache/object files are present
    (.onnx/.npy/.npz/.pt/.pth/.safetensors/.weights/.pyc/.a/.o/.obj);
  * the ONLY .f32 files are the seven allowlisted built-in embeddings
    under ``chelsea_core/builtins/``, SHA-256-pinned exactly as in
    scripts/audit-artifacts.cjs / scripts/prepack-audit.cjs
    (embeddings/builtins/, owner-confirmed redistribution) — any other
    .f32, or a pinned name with wrong bytes, fails;
  * no absolute or ``..`` member names.

Exits non-zero on any violation. Pure stdlib; runs on any platform.
"""

import hashlib
import sys
import zipfile
from pathlib import PurePosixPath

# Phase 9 built-in pins (keep in sync with scripts/audit-artifacts.cjs,
# scripts/prepack-audit.cjs and docs/embeddings.md).
BUILTIN_PINS = {
    "skye.f32": "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad",
    "sebastien.f32": "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044",
    "axel.f32": "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014",
    "harper.f32": "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4",
    "quinn.f32": "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050",
    "justus.f32": "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466",
    "solara.f32": "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5",
}

FORBIDDEN_EXT = {
    ".onnx",
    ".npy",
    ".npz",
    ".pt",
    ".pth",
    ".safetensors",
    ".weights",
    ".pyc",
    ".a",
    ".o",
    ".obj",
}


def audit_wheel(path):
    problems = []
    with zipfile.ZipFile(path) as zf:
        names = zf.namelist()
        if not any("_native/" in n and not n.endswith("/") for n in names):
            problems.append("no _native/ native libraries in wheel")
        for name in names:
            posix = PurePosixPath(name)
            if posix.is_absolute() or ".." in posix.parts:
                problems.append(f"unsafe member name: {name}")
                continue
            ext = posix.suffix.lower()
            if ext == ".f32":
                # Only the seven pinned built-ins, only under
                # chelsea_core/builtins/, only with pinned bytes.
                # Wheels store package data either at the zip root
                # (``chelsea_core/builtins/<name>``) or, for a
                # non-pure platform wheel, under
                # ``<dist>.data/purelib/chelsea_core/builtins/<name>``
                # (setuptools layout; the installer unpacks purelib
                # data into the package directory). Accept exactly
                # those two layouts, nothing else.
                parts = posix.parts
                in_builtins = (
                    len(parts) >= 3
                    and parts[-3:-1] == ("chelsea_core", "builtins")
                    and (
                        len(parts) == 3
                        or (len(parts) == 5 and parts[-4] == "purelib")
                    )
                )
                if not in_builtins or posix.name not in BUILTIN_PINS:
                    problems.append(f"non-allowlisted .f32 in wheel: {name}")
                    continue
                data = zf.read(name)
                digest = hashlib.sha256(data).hexdigest()
                if len(data) != 1024 or digest != BUILTIN_PINS[posix.name]:
                    problems.append(f"built-in pin mismatch in wheel: {name}")
                continue
            if ext in FORBIDDEN_EXT:
                problems.append(f"forbidden file in wheel: {name}")
    return problems


def main(argv):
    if len(argv) < 2:
        print("usage: audit-wheel.py <wheel> [<wheel> ...]", file=sys.stderr)
        return 2
    failed = False
    for wheel in argv[1:]:
        try:
            problems = audit_wheel(wheel)
        except Exception as exc:  # unreadable / not a zip: fail loudly
            print(f"wheel audit FAILED: {wheel}: {exc}", file=sys.stderr)
            failed = True
            continue
        if problems:
            failed = True
            print(f"wheel audit FAILED: {wheel}", file=sys.stderr)
            for problem in problems:
                print(f"  - {problem}", file=sys.stderr)
        else:
            print(f"wheel audit OK: {wheel}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
