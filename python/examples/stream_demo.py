"""Example: streaming arbitrary chunks / f32le bytes through Chelsea.

Demonstrates the synchronous iterable adapters
(:func:`chelsea_core.stream_samples` and
:func:`chelsea_core.stream_pcm`): irregular chunk sizes (including
splits inside a 4-byte sample) are reassembled into 960-sample
frames, outputs are pulled lazily, and the ``finish()`` tail is
appended at end-of-stream (output length is engine-native).

Without ``--models`` the example runs against a tiny in-process
fake echo handle so the framing mechanics can be seen with no
native library and no models::

    python3 examples/stream_demo.py

With ``--models DIR`` it drives the real engine with the synthetic
test embedding (mechanics only -- never a real voice), generating
deterministic synthetic noise as f32le input::

    python3 examples/stream_demo.py --models /path/to/models \
        [--seconds 1.0] [--out out.f32le]

The native library is located via $CHELSEA_LIB or the staged
prebuild in this repo. Fake mode prints frame/output counts and
checks (bounded diagnostics route) that reassembly preserved the
init/final-partial policy; real mode writes f32le output bytes.
"""

from __future__ import annotations

import argparse
import sys
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from chelsea_core import (  # noqa: E402
    FRAME_SAMPLES,
    ChelseaAudio,
    encode_f32le,
    stream_pcm,
    stream_samples,
    synthetic_embedding,
)


class EchoHandle:
    """Fake handle: doubles each frame, fixed tail -- mechanics demo only."""

    def __init__(self):
        self.process_calls = 0
        self.finish_calls = 0

    def process(self, frame):
        self.process_calls += 1
        return array("f", [v * 2 for v in frame])

    def finish(self):
        self.finish_calls += 1
        return array("f", [7.0, 8.0, 9.0])

    def reset(self):
        pass


def chunked(data: array, sizes: list[int]):
    """Yield irregular slices of ``data`` (samples), cycling forever."""
    off, i = 0, 0
    while off < len(data):
        size = sizes[i % len(sizes)]
        i += 1
        yield data[off : off + size]
        off += size


def chunked_bytes(raw: bytes, sizes: list[int]):
    """Yield irregular byte slices (splitting samples), cycling."""
    off, i = 0, 0
    while off < len(raw):
        size = sizes[i % len(sizes)]
        i += 1
        yield raw[off : off + size]
        off += size


def synthetic(seconds: float) -> array:
    n = round(seconds * 48000)
    out = array("f", [0.0]) * n
    s = 99
    for i in range(n):
        s = (s * 1103515245 + 12345) & 0x7FFFFFFF
        out[i] = (s / 1073741824 - 1) * 0.05
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Stream irregular chunks through Chelsea.")
    parser.add_argument("--models", default=None, help="real engine (default: fake echo handle)")
    parser.add_argument("--seconds", type=float, default=0.1, help="synthetic input duration")
    parser.add_argument("--out", default=None, help="f32le output file (real mode only)")
    args = parser.parse_args(argv)

    samples = synthetic(args.seconds)
    sizes = [1, 479, 0, 481, 960, 2000]

    fake = args.models is None
    handle = EchoHandle() if fake else ChelseaAudio(args.models, synthetic_embedding())
    label = "FAKE echo handle" if fake else "real engine, SYNTHETIC TEST embedding"
    try:
        # Float path: pull outputs lazily, count only (bounded memory).
        total = 0
        out_chunks = 0
        for out in stream_samples(handle, chunked(samples, sizes)):
            total += len(out)
            out_chunks += 1
        frames_hint = -(-len(samples) // FRAME_SAMPLES)
        print(
            f"{label}: float stream {len(samples)} samples in ({frames_hint} frames incl. pad) "
            f"-> {total} samples out in {out_chunks} chunks"
        )
        if fake:
            print(f"  fake calls: process={handle.process_calls}, finish={handle.finish_calls}")
            expected = frames_hint * FRAME_SAMPLES + 3
            status = "OK" if total == expected else f"MISMATCH (expected {expected})"
            print(f"  fake-mode length check: {status}")

        # Byte path must be run on a fresh/reset handle (single-use streams).
        handle.reset()
        raw = encode_f32le(samples)
        written = 0
        sink = Path(args.out).open("wb") if (args.out and not fake) else None
        try:
            for out_b in stream_pcm(handle, chunked_bytes(raw, [1, 3, 5, 7, 4000])):
                written += len(out_b)
                if sink is not None:
                    sink.write(out_b)
        finally:
            if sink is not None:
                sink.close()
        print(f"{label}: f32le stream {len(raw)} bytes in -> {written} bytes out")
        if fake:
            print(f"  fake calls after pcm: process={handle.process_calls}, finish={handle.finish_calls}")
        elif args.out:
            print(f"  wrote {Path(args.out).resolve()} ({written} bytes)")
        return 0
    finally:
        if not fake:
            handle.close()


if __name__ == "__main__":
    raise SystemExit(main())
