"""Python binding parity test (mirrors test_registry.c / Node / JNI host).

Usage: CHELSEA_LIB=<libchelsea.so> python3 test_parity.py <models-dir>
Prints ``PASS <total-samples>``; exits non-zero on any failure.
Uses only synthetic embeddings and the public model fixture.
"""

from __future__ import annotations

import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "python"))

from chelsea import (  # noqa: E402
    CHELSEA_ERR_ALREADY_EXISTS,
    CHELSEA_ERR_INVALID_ARGUMENT,
    CHELSEA_ERR_INVALID_STATE,
    CHELSEA_ERR_NOT_FOUND,
    ChelseaAudio,
    ChelseaError,
    synthetic_embedding,
)


def make_frame(seed: int = 12345, n: int = 960) -> list[float]:
    s = seed
    out = []
    for _ in range(n):
        s = (s * 1103515245 + 12345) & 0x7FFFFFFF
        out.append((s / 1073741824.0 - 1.0) * 0.1)
    return out


def expect_error(code: int, fn, what: str) -> None:
    try:
        fn()
    except ChelseaError as exc:
        assert exc.code == code, f"{what}: code {exc.code} != {code} ({exc})"
        return
    raise AssertionError(f"{what}: expected ChelseaError({code})")


def main() -> int:
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <models-dir>", file=sys.stderr)
        return 2
    models = sys.argv[1]
    emb = synthetic_embedding(256)

    with ChelseaAudio(models, emb) as eng:
        assert eng.embedding_dim() == 256
        assert eng.embedding_count() == 0
        assert eng.embedding_list() == []
        assert eng.selected_embedding() == ""

        eng.register_embedding("alt", emb)
        assert eng.embedding_exists("alt") is True
        assert eng.embedding_count() == 1
        assert eng.embedding_list() == ["alt"]
        got = eng.get_embedding("alt")
        assert got[0] == 1.0 and got[1] == 0.0 and len(got) == 256

        expect_error(CHELSEA_ERR_NOT_FOUND, lambda: eng.get_embedding("missing"), "get unknown")
        expect_error(
            CHELSEA_ERR_INVALID_ARGUMENT,
            lambda: eng.register_embedding("bad", emb[:-1]),
            "wrong dim",
        )
        bad = list(emb)
        bad[3] = float("nan")
        expect_error(
            CHELSEA_ERR_INVALID_ARGUMENT,
            lambda: eng.register_embedding("bad2", bad),
            "NaN rejected",
        )
        expect_error(
            CHELSEA_ERR_INVALID_ARGUMENT,
            lambda: eng.register_embedding("", emb),
            "empty name",
        )
        expect_error(
            CHELSEA_ERR_ALREADY_EXISTS,
            lambda: eng.register_embedding("alt", emb),
            "duplicate",
        )
        eng.register_embedding("alt", emb, overwrite=True)

        eng.select_embedding("alt")
        assert eng.selected_embedding() == "alt"
        expect_error(
            CHELSEA_ERR_INVALID_STATE,
            lambda: eng.remove_embedding("alt"),
            "remove selected",
        )
        eng.set_target(emb)
        assert eng.selected_embedding() == ""
        eng.remove_embedding("alt")
        assert eng.embedding_exists("alt") is False
        expect_error(
            CHELSEA_ERR_NOT_FOUND, lambda: eng.remove_embedding("alt"), "remove unknown"
        )

        expect_error(
            CHELSEA_ERR_INVALID_ARGUMENT,
            lambda: eng.configure(steps=0),
            "steps=0",
        )
        expect_error(
            CHELSEA_ERR_INVALID_ARGUMENT,
            lambda: eng.configure(pitch=float("nan")),
            "NaN pitch",
        )

        frame = make_frame()
        total = 0
        for _ in range(50):
            y = eng.process(frame)
            assert all(math.isfinite(v) for v in y)
            total += len(y)
        tail = eng.finish()
        assert tail, "finish must drain"
        total += len(tail)
        assert eng.finish() == []
        expect_error(
            CHELSEA_ERR_INVALID_ARGUMENT, lambda: eng.process(frame), "process after finish"
        )
        eng.reset()
        assert eng.process(frame) is not None
        print(f"PASS {total}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
