"""Offline-throughput benchmark for the Python chelsea_core package.

Python equivalent of ``scripts/benchmark-offline.cjs``. Measures
wall-clock time per phase -- separately from engine init and from
file IO -- for:

1. ``convert_wav`` (offline WAV path, pipeline_depth 1 and 16)
2. the direct synchronous frame API (``ChelseaAudio.process``)
3. the synchronous streaming iterable (``stream_samples``)

RTF = wall time / audio duration (output seconds for convert_wav;
input seconds for the frame/stream APIs, documented per row). No
pacing is applied anywhere. Results are compared across paths:
byte-exact depth parity for ``convert_wav``, output sample-count
parity for the frame/stream rows, and one untimed exact-parity
check (float32 ``convert_wav`` output vs the direct frame API,
bounded first-mismatch diagnostics). RTF numbers are local
measurements only and make no promise relative to any other engine.

Peak RSS is reported from ``resource.getrusage`` (``ru_maxrss``).

Usage::

    CHELSEA_TEST_MODELS=/path/to/models python3 scripts/benchmark_offline.py \
        [--seconds N] [--wav FILE] [--models DIR] [--runs 3] [--label TEXT]

Without a models directory the script exits 2 with instructions;
native inference is never silently skipped. Input audio: ``--wav``
(any supported WAV) or ``--seconds N`` of synthetic deterministic
noise generated in memory (IO-excluded by construction). Timings
printed are medians of the runs (min in parentheses).
"""

from __future__ import annotations

import argparse
import resource
import struct
import sys
import time
from array import array
from pathlib import Path

# Allow running from the source tree without installing the package:
# python/scripts/benchmark_offline.py -> repo python/ dir on sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from chelsea_core import (  # noqa: E402
    FRAME_SAMPLES,
    ChelseaAudio,
    convert_wav,
    decode_wav,
    encode_wav,
    stream_samples,
    synthetic_embedding,
)


def median(values: list[float]) -> float:
    ordered = sorted(values)
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2


def synthetic_noise(seconds: float) -> array:
    """Deterministic pseudo-random mono noise (LCG) at 48 kHz."""
    n = round(seconds * 48000)
    out = array("f", [0.0]) * n
    s = 1234567
    for i in range(n):
        s = (s * 1103515245 + 12345) & 0x7FFFFFFF
        out[i] = (s / 1073741824 - 1) * 0.05
    return out


def bench(fn, runs: int):
    """Run ``fn`` ``runs`` times; return (median_ms, min_ms, last_value)."""
    times: list[float] = []
    value = None
    for _ in range(runs):
        t0 = time.perf_counter()
        value = fn()
        times.append((time.perf_counter() - t0) * 1000.0)
    return median(times), min(times), value


def peak_rss_mib() -> float:
    """Peak RSS (MiB) of this process via ru_maxrss (KiB on Linux)."""
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0


def first_byte_mismatch(a: bytes, b: bytes) -> int | None:
    """Index of first differing byte, or None (bounded diagnostic)."""
    if len(a) != len(b):
        return -2
    for i in range(len(a)):
        if a[i] != b[i]:
            return i
    return None


def first_sample_mismatch(a: array, b: array) -> int | None:
    """Index of first differing float32 sample (bit-exact), or None."""
    if len(a) != len(b):
        return -2
    for i in range(len(a)):
        if struct.pack("<f", a[i]) != struct.pack("<f", b[i]):
            return i
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--models", default=None, help="models directory")
    parser.add_argument("--seconds", type=float, default=2.0, help="synthetic input seconds")
    parser.add_argument("--wav", default=None, help="input WAV file")
    parser.add_argument("--runs", type=int, default=3, help="repetitions per row (median)")
    parser.add_argument("--label", default="benchmark", help="label for the header line")
    args = parser.parse_args(argv)

    import os

    models = args.models or os.environ.get("CHELSEA_TEST_MODELS")
    if not models or not os.path.isdir(models):
        print(
            "benchmark-offline: no models directory. Set CHELSEA_TEST_MODELS "
            "or pass --models DIR (native inference is required; nothing "
            "was benchmarked).",
            file=sys.stderr,
        )
        return 2
    if args.runs < 1:
        print("benchmark-offline: --runs must be >= 1", file=sys.stderr)
        return 2
    print(f"chelsea_core offline benchmark ({args.label})")
    print(f"models: {models}")

    # --- Input preparation (IO measured separately, excluded from RTF) ---
    t_io = time.perf_counter()
    if args.wav:
        input_wav = Path(args.wav).read_bytes()
        input_desc = str(Path(args.wav).resolve())
    else:
        input_wav = encode_wav(synthetic_noise(args.seconds))
        input_desc = f"{args.seconds:g}s synthetic noise"
    io_ms = (time.perf_counter() - t_io) * 1000.0
    print(
        f"input: {input_desc} ({len(input_wav)} bytes, prepared in "
        f"{io_ms:.1f} ms -- excluded from RTF)"
    )

    # --- Init (measured separately, excluded from RTF) ---
    t_init = time.perf_counter()
    eng = ChelseaAudio(models, synthetic_embedding())
    init_ms = (time.perf_counter() - t_init) * 1000.0
    print(f"init (excluded from RTF): create {init_ms:.1f} ms; peak RSS now {peak_rss_mib():.1f} MiB")
    try:
        decoded = decode_wav(input_wav)
        samples = decoded.samples
        input_seconds = len(samples) / 48000
        frame_count = -(-len(samples) // FRAME_SAMPLES)

        def frame_at(f: int) -> array:
            start = f * FRAME_SAMPLES
            avail = max(0, min(FRAME_SAMPLES, len(samples) - start))
            if avail == FRAME_SAMPLES:
                return samples[start : start + FRAME_SAMPLES]
            frame = array("f", [0.0]) * FRAME_SAMPLES
            frame[:avail] = samples[start : start + avail]
            return frame

        def direct_run(collect: bool = False):
            eng.reset()
            parts: list[array] = []
            total = 0
            for f in range(frame_count):
                y = array("f", eng.process(frame_at(f)))
                total += len(y)
                if collect:
                    parts.append(y)
            tail = array("f", eng.finish())
            total += len(tail)
            if collect:
                parts.append(tail)
                baseline = array("f")
                for p in parts:
                    baseline.extend(p)
                return total, baseline
            return total, None

        # 1a/1b. convert_wav, sequential (Python has no issue-ahead;
        # pipeline_depth is validated parity only -- see wav.py).
        conv1 = bench(lambda: convert_wav(eng, input_wav, pipeline_depth=1), args.runs)
        conv16 = bench(lambda: convert_wav(eng, input_wav, pipeline_depth=16), args.runs)
        mismatch = first_byte_mismatch(conv1[2].wav, conv16[2].wav)
        identical = mismatch is None
        if not identical:
            print(
                f"WARNING: convert_wav depth 1 vs 16 outputs differ "
                f"(first mismatch byte {mismatch}; should be identical)"
            )
        conv_stats = conv1[2].stats

        # 2. Direct frame API, strictly sequential.
        direct = bench(lambda: direct_run()[0], args.runs)
        # 3. Streaming iterable, irregular chunks.
        def stream_run() -> int:
            eng.reset()
            chunks: list[array] = []
            off, sizes = 0, [100, 860, 960, 5000, 1]
            i = 0
            while off < len(samples):
                size = sizes[i % len(sizes)]
                chunks.append(samples[off : off + size])
                off += size
                i += 1
            if off == 0:
                chunks = []
            return sum(len(y) for y in stream_samples(eng, chunks))

        streamed = bench(stream_run, args.runs)
        frame_parity = (
            direct[2] == conv_stats.output_samples == streamed[2]
        )
        if not frame_parity:
            print(
                f"WARNING: output sample counts differ across paths "
                f"(convert_wav={conv_stats.output_samples}, direct={direct[2]}, "
                f"stream={streamed[2]})"
            )

        # Untimed exact-parity check: float32 convert vs direct baseline
        # (bounded first-mismatch diagnostic; no whole-array diff).
        _, baseline = direct_run(collect=True)
        parity_res = convert_wav(eng, input_wav, output_format="float32", pipeline_depth=1)
        parity_samples = decode_wav(parity_res.wav).samples
        bad = first_sample_mismatch(parity_samples, baseline)
        exact_parity = bad is None

        out_sec = conv_stats.output_seconds

        def fmt(ms: float, seconds: float) -> str:
            rtf = ms / (seconds * 1000.0) if seconds > 0 else 0.0
            return f"{ms:.1f} ms wall, RTF {rtf:.3f}"

        print("")
        print(
            f"audio: input {input_seconds:.2f} s -> output {out_sec:.2f} s "
            f"({conv_stats.output_samples} samples), {frame_count} frames + finish tail"
        )
        print(f"medians of {args.runs} runs (min in parentheses); init and IO excluded:")
        print(
            f"  convert_wav depth 1 : {fmt(conv1[0], out_sec)} (min {conv1[1]:.1f} ms)  "
            f"[decode {conv1[2].timings.decode_ms:.1f} ms, convert {conv1[2].timings.convert_ms:.1f} ms, "
            f"encode {conv1[2].timings.encode_ms:.1f} ms; stats.rtf {conv_stats.rtf:.3f} is convert-only]"
        )
        print(
            f"  convert_wav depth 16: {fmt(conv16[0], out_sec)} (min {conv16[1]:.1f} ms)  "
            f"[batching: {'outputs identical to depth 1' if identical else 'OUTPUTS DIFFER'}]"
        )
        print(f"  frame API direct    : {fmt(direct[0], input_seconds)} (min {direct[1]:.1f} ms)  [RTF vs input seconds]")
        print(f"  stream_samples      : {fmt(streamed[0], input_seconds)} (min {streamed[1]:.1f} ms)  [RTF vs input seconds; irregular chunks]")
        print(
            f"  stream overhead (stream - direct): {streamed[0] - direct[0]:.1f} ms "
            f"({((streamed[0] / direct[0] - 1) * 100) if direct[0] else 0:.1f}%)"
        )
        print(f"  output sample-count parity across paths: {'OK' if frame_parity else 'MISMATCH (see warning above)'}")
        print(
            f"  exact parity (float32 convert vs direct, bit-exact): "
            f"{'OK' if exact_parity else f'FAIL first mismatch index {bad}'}"
        )
        print(f"  peak RSS (ru_maxrss): {peak_rss_mib():.1f} MiB")
        print("note: RTF here is a local measurement only; no speed is promised relative to any other engine.")
        return 0 if (identical and frame_parity and exact_parity) else 1
    finally:
        eng.close()


if __name__ == "__main__":
    raise SystemExit(main())
