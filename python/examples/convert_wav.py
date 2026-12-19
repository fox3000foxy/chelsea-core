"""Example: convert a WAV file to a target voice.

Python equivalent of ``examples/convert-wav-to-skye.cjs``:

  --models DIR       Chelsea model sessions directory (fbank/asr/gtm/
                     dit/vocos/... .onnx files you have rights to use)
  --builtin ID       One of the seven bundled built-in embeddings
                     (phase 9: skye, sebastien, axel, harper, quinn,
                     justus, solara -- see docs/embeddings.md).
  --embedding FILE   Or a user-supplied embedding: a .npy file
                     (float32, shape (256,)) or a raw little-endian
                     float32 file of exactly 256 values. A private or
                     unreviewed Flamingo/Fortune pack must never be
                     bundled or passed off here; supply only an
                     embedding you are authorized to use.
  --input FILE.wav   Source WAV (any supported format/rate; see
                     chelsea_core.wav -- e.g. a properly licensed
                     public-corpus sample such as LibriSpeech, CC BY 4.0)
  --out FILE.wav     Destination WAV (48 kHz mono, pcm16 by default)

If neither --builtin nor --embedding is given, the example falls
back to the deterministic SYNTHETIC test embedding and labels the
run loudly: the output is a mechanics test, NOT a real target
voice. (Phase 7 located a legitimate LOCAL MeanVC2 Skye fixture --
the public Voracle v1.0.1 APK extraction, hash-pinned in the public
catalogs; phase 9 ships that same pinned set as built-ins with
owner-confirmed redistribution permission -- see
docs/embeddings.md. Note the unrelated Beatrice "skye" voice (a
speaker index in the Beatrice/Flamingo pack) is a different
embedding space and must never be passed off as this MeanVC2
embedding.)

Usage:
    python3 examples/convert_wav.py \
        --models /path/to/models \
        --embedding /path/to/target.npy \
        --input /path/to/sample.wav \
        --out /path/to/out.wav [--format pcm16|float32] [--drop-finish-tail]

The native library is located via $CHELSEA_LIB or the staged prebuild
in this repo (see chelsea_core._core). Per-phase timings and RTF are
printed (convert wall time only; init and file IO excluded separately).
Output length is engine-native, not equal to input length.
"""

from __future__ import annotations

import argparse
import ast
import struct
import sys
import time
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from chelsea_core import ChelseaAudio, convert_wav, load_builtin_embedding, synthetic_embedding  # noqa: E402


def load_embedding_file(path: Path) -> array:
    """Load a user-supplied embedding (.npy float32 (256,) or raw f32le).

    Minimal .npy v1/v2 reader for a 1-D float32 array -- enough for
    the documented shape without a numpy dependency. Dimension is
    validated by ChelseaAudio creation (exact dim, finite).
    """
    data = path.read_bytes()
    if len(data) >= 6 and data[0] == 0x93 and data[1:6] == b"NUMPY":
        major = data[6]
        if major >= 2:
            (header_len,) = struct.unpack_from("<I", data, 8)
            header_start = 12
        else:
            (header_len,) = struct.unpack_from("<H", data, 8)
            header_start = 10
        header_text = data[header_start : header_start + header_len].decode("latin1")
        try:
            header = ast.literal_eval(header_text.strip())
        except (SyntaxError, ValueError) as exc:
            raise ValueError(
                f"embedding .npy at {path} has an unparsable header: {header_text[:120]!r}"
            ) from exc
        if not isinstance(header, dict) or header.get("descr") not in ("<f4", "float32"):
            raise ValueError(
                f"embedding .npy at {path} is not little-endian float32 "
                f"(header: {header_text.strip()[:120]})"
            )
        if header.get("fortran_order"):
            raise ValueError(f"embedding .npy at {path} is Fortran-ordered (unsupported)")
        payload = data[header_start + header_len :]
        if len(payload) % 4:
            raise ValueError(f"embedding .npy data at {path} is not a multiple of 4 bytes")
        out = array("f")
        out.frombytes(payload)
        if sys.byteorder != "little":
            out.byteswap()
        return out
    if len(data) % 4:
        raise ValueError(
            f"embedding file {path} ({len(data)} bytes) is neither .npy nor "
            "raw f32le (multiple of 4)"
        )
    out = array("f")
    out.frombytes(data)
    if sys.byteorder != "little":
        out.byteswap()
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Convert a WAV to a user-supplied target voice.")
    parser.add_argument("--models", required=True, help="Chelsea models directory")
    parser.add_argument("--input", required=True, help="source WAV file")
    parser.add_argument("--out", required=True, help="destination WAV file")
    parser.add_argument("--builtin", default=None, help="built-in embedding id (skye|sebastien|axel|harper|quinn|justus|solara)")
    parser.add_argument("--embedding", default=None, help="user-authorized .npy/raw-f32le embedding")
    parser.add_argument("--format", choices=("pcm16", "float32"), default="pcm16", help="output WAV format")
    parser.add_argument("--drop-finish-tail", action="store_true", help="skip the engine finish() tail")
    args = parser.parse_args(argv)
    if args.builtin and args.embedding:
        parser.error("pass only one of --builtin or --embedding")

    label = "USER TARGET"
    if args.builtin:
        builtin = load_builtin_embedding(args.builtin)
        target = builtin.values
        label = f"BUILTIN {builtin.id.upper()}"
        print(f"embedding: built-in {builtin.id} ({len(target)} values, sha256 {builtin.sha256[:12]}...)")
        synthetic = False
    elif args.embedding is not None:
        target = load_embedding_file(Path(args.embedding))
        print(f"embedding: {Path(args.embedding).resolve()} ({len(target)} values, user-supplied)")
        synthetic = False
    else:
        synthetic = True
        label = "SYNTHETIC TEST"
        target = synthetic_embedding()
        print(
            "WARNING: no --builtin/--embedding supplied -- using the SYNTHETIC TEST "
            "embedding. This output is a mechanics test, NOT a real target voice."
        )

    # ChelseaAudio validates the target dimension/finiteness (INVALID_ARGUMENT).
    eng = ChelseaAudio(args.models, target)
    try:
        t0 = time.perf_counter()
        input_bytes = Path(args.input).read_bytes()
        read_ms = (time.perf_counter() - t0) * 1000.0
        result = convert_wav(
            eng,
            input_bytes,
            output_format=args.format,
            drop_finish_tail=args.drop_finish_tail,
        )
        t1 = time.perf_counter()
        Path(args.out).write_bytes(result.wav)
        write_ms = (time.perf_counter() - t1) * 1000.0
        stats, timings = result.stats, result.timings
        print(
            f"{label} conversion: {stats.input_frames} frames @ {stats.input_sample_rate} Hz "
            f"({stats.input_channels} ch) -> {stats.output_seconds:.2f} s out "
            f"({stats.output_samples} samples), {stats.frames} engine frames, "
            f"tail {'kept' if stats.finish_tail_kept else 'dropped'}"
        )
        print(
            f"timings: read {read_ms:.1f} ms, decode {timings.decode_ms:.1f} ms, "
            f"init(reset) {timings.init_ms:.1f} ms, convert {timings.convert_ms:.1f} ms, "
            f"encode {timings.encode_ms:.1f} ms, write {write_ms:.1f} ms"
        )
        print(
            f"RTF {stats.rtf:.3f} (convert wall time / output duration; init and "
            f"file IO excluded{'; SYNTHETIC embedding -- not a quality result' if synthetic else ''})"
        )
        print(f"wrote {Path(args.out).resolve()} ({len(result.wav)} bytes)")
        return 0
    finally:
        eng.close()


if __name__ == "__main__":
    raise SystemExit(main())
