"""Offline WAV conversion on top of a Chelsea handle (phase 6).

Python equivalent of the Node phase-5 ``lib/wav.cjs``: pure
formatting/framing code around the same 960-sample frame API -- no
inference is duplicated, and there is no real-time pacing.

Supported input formats (explicit contract)
-------------------------------------------
``decode_wav`` accepts RIFF/WAVE files with:

- Audio formats: integer PCM (1) at 8 (unsigned), 16, 24, or 32
  bits; IEEE float (3) at 32 or 64 bits; and WAVE_FORMAT_EXTENSIBLE
  (``0xFFFE``) whose SubFormat GUID resolves to PCM or float (the
  widely-used DAW export form).
- Channels: 1 (mono, used as-is) or 2 (stereo, downmixed by
  averaging ``(L + R) / 2``). Other channel counts are rejected.
- Sample rates: any integer rate in 8000-192000 Hz. 48000 Hz passes
  through untouched; other rates are resampled to 48000 Hz by linear
  interpolation (documented convenience resampler -- for production
  quality, pre-convert with a high-quality resampler such as
  ffmpeg's soxr and hand ``convert_wav`` a 48 kHz file).
- The ``data`` chunk size must be a multiple of the block alignment;
  trailing chunks after ``data`` are ignored. Decoded samples must
  be finite (float +/-Inf/NaN in the file are rejected).

Anything else (compressed formats such as mu-law/ADPCM, RF64,
truncated files, missing ``fmt ``/``data`` chunks) is rejected with
``ChelseaError`` INVALID_ARGUMENT naming the supported set.

Output formats
--------------
``encode_wav``/``convert_wav`` write canonical 48 kHz mono WAV:
``"pcm16"`` (default; samples clamped to [-1, 1] and rounded to the
nearest int16 step with JavaScript ``Math.round`` semantics so the
bytes match the Node encoder exactly) or ``"float32"`` (raw IEEE
samples, no clamping, bit-exact -- including ``-0.0``).

Length policy (explicit)
------------------------
Input samples are grouped into 960-sample frames; a final partial
frame is zero-padded and processed (the same ``"pad"`` policy as the
stream adapters). Conversion output is the concatenation of engine
outputs -- its length is **not** the input length: the engine holds
lookahead, emits variable-length output per frame, and ``finish()``
appends a drain tail (unless ``drop_finish_tail`` is set, in which
case ``finish()`` is not called and the ending is truncated by
roughly the tail's worth of audio).

Timings
-------
``convert_wav`` reports wall-clock milliseconds:

- ``io_ms`` -- materializing the caller's byte view as ``bytes``
  (the caller's own file read is outside this API and not timed).
- ``decode_ms`` -- WAV parse + sample conversion + downmix/resample.
- ``init_ms`` -- option validation + engine ``reset()``.
- ``convert_ms`` -- the inference loop (``process()`` frames +
  ``finish()``). This is the number behind RTF; no pacing is added.
- ``encode_ms`` -- output concatenation + WAV encoding.
- ``total_ms`` -- end-to-end inside ``convert_wav``.

RTF in ``stats.rtf`` is ``convert_ms`` divided by the output audio
duration in ms: RTF < 1 means faster than real time. It makes **no**
comparison or promise relative to any other engine.

Memory
------
Unlike streaming, conversion takes a complete WAV file in memory
(input bytes + decoded samples + engine outputs + encoded WAV are
held simultaneously), exactly like the Node API. For long programs
or bounded memory, drive :mod:`chelsea_core.stream` instead and
write incremental outputs yourself; ``encode_wav`` also accepts the
full sample sequence only. This module never reads or writes files.

Batching investigation note
---------------------------
The Node API accepts ``pipeline_depth`` (in-flight ``process()``
calls). In Python the synchronous handle is strictly serial and the
async adapter serializes per handle (one handle, one thread at a
time in the C ABI), so issue-ahead cannot change semantics or
results and gives no throughput here either. ``pipeline_depth`` is
validated (integer 1-64) for API parity and otherwise has no
effect; ``1`` reproduces strict sequential semantics exactly.

Examples
--------
>>> from chelsea_core.wav import decode_wav, encode_wav
>>> from array import array
>>> raw = encode_wav(array("f", [0.0, 0.5]))
>>> dec = decode_wav(raw)
>>> dec.sample_rate, len(dec.samples)
(48000, 2)
"""

from __future__ import annotations

import math
import struct
import sys
import time
from array import array
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from ._core import (
    CHELSEA_ERR_INVALID_ARGUMENT,
    FRAME_SAMPLES,
    ChelseaError,
)
from .stream import FrameProcessor, SyncHandleLike, assert_sync_handle

__all__ = [
    "SAMPLE_RATE",
    "MIN_SAMPLE_RATE",
    "MAX_SAMPLE_RATE",
    "DEFAULT_PIPELINE_DEPTH",
    "DecodedWav",
    "ConvertWavTimings",
    "ConvertWavStats",
    "ConvertWavResult",
    "decode_wav",
    "encode_wav",
    "convert_wav",
]

#: Engine/output sample rate (Hz). The pipeline is 48 kHz mono throughout.
SAMPLE_RATE = 48000
#: Minimum accepted input sample rate (Hz).
MIN_SAMPLE_RATE = 8000
#: Maximum accepted input sample rate (Hz).
MAX_SAMPLE_RATE = 192000
#: Default ``pipeline_depth`` accepted by ``convert_wav`` (validated; see
#: the batching note in the module docstring).
DEFAULT_PIPELINE_DEPTH = 16

_PCM_SCALES = {8: 128.0, 16: 32768.0, 24: 8388608.0, 32: 2147483648.0}


def _invalid(message: str) -> ChelseaError:
    """Build an INVALID_ARGUMENT ChelseaError."""
    return ChelseaError(CHELSEA_ERR_INVALID_ARGUMENT, message)


def _js_round(x: float) -> int:
    """JavaScript ``Math.round`` for finite ``x`` (half toward +inf).

    Python's built-in ``round`` is banker's rounding and would
    produce different pcm16 bytes at exact .5 steps; the Node
    encoder's bytes are the parity target.
    """
    return math.floor(x + 0.5)


@dataclass(frozen=True)
class DecodedWav:
    """Summary of a decoded WAV file (see :func:`decode_wav`).

    Attributes:
        samples: Mono ``array('f')`` samples (downmixed, resampled
            to 48 kHz when needed), finite.
        channels: Input channel count (1 or 2).
        sample_rate: Input sample rate (Hz), pre-resample.
        format: Resolved audio format kind, ``"pcm"`` or ``"float"``.
        bits_per_sample: Input bits per sample.
        input_frames: Sample frames in the file (per channel,
            pre-resample).
    """

    samples: array
    channels: int
    sample_rate: int
    format: str
    bits_per_sample: int
    input_frames: int


@dataclass(frozen=True)
class ConvertWavTimings:
    """Wall-clock phase timings (ms) from :func:`convert_wav`."""

    io_ms: float
    decode_ms: float
    init_ms: float
    convert_ms: float
    encode_ms: float
    total_ms: float


@dataclass(frozen=True)
class ConvertWavStats:
    """Frame/sample counts and RTF from :func:`convert_wav`."""

    input_sample_rate: int
    input_channels: int
    input_format_bits: int
    input_frames: int
    input_samples: int
    frames: int
    output_samples: int
    output_seconds: float
    rtf: float
    finish_tail_kept: bool


@dataclass(frozen=True)
class ConvertWavResult:
    """Result of :func:`convert_wav`: WAV bytes, timings, stats."""

    wav: bytes
    timings: ConvertWavTimings
    stats: ConvertWavStats


def _type_name(value: Any) -> str:
    """Human-readable type label for error messages."""
    return type(value).__name__


def _resample_linear_48000(samples: array, from_rate: int) -> array:
    """Resample mono samples to 48000 Hz by linear interpolation.

    Endpoints are preserved (first sample exact, last output sample
    at-or-before the last input sample). Documented convenience
    resampler, not high-quality SRC. Mirrors the Node resampler
    operation-for-operation, including ``a or 0.0`` (which maps
    ``-0.0`` to ``+0.0`` exactly as the Node ``|| 0`` does).
    """
    out_len = _js_round(len(samples) * SAMPLE_RATE / from_rate)
    out = array("f", [0.0]) * out_len
    if not samples:
        return out
    step = from_rate / SAMPLE_RATE
    last = len(samples) - 1
    for i in range(out_len):
        pos = i * step
        j = math.floor(pos)
        frac = pos - j
        a = samples[min(j, last)] or 0.0
        b = samples[min(j + 1, last)] or 0.0
        out[i] = a + (b - a) * frac
    return out


def decode_wav(data: bytes | bytearray | memoryview) -> DecodedWav:
    """Decode WAV bytes (bytes-like) to mono 48 kHz float samples.

    See the module docstring for the explicit supported-format
    contract. Raises ``ChelseaError`` INVALID_ARGUMENT on any
    unsupported/malformed input.

    Example
    -------
    >>> raw = pathlib.Path("in.wav").read_bytes()  # doctest: +SKIP
    >>> dec = decode_wav(raw)  # doctest: +SKIP
    """
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise _invalid(f"WAV input must be a bytes-like object (got {_type_name(data)})")
    view = memoryview(data)
    n = len(view)
    if n < 44:
        raise _invalid(
            f"WAV input too small ({n} bytes): a RIFF/WAVE header plus fmt "
            "and data chunks are required"
        )

    def tag(off: int) -> str:
        return bytes(view[off : off + 4]).decode("ascii", "replace")

    if tag(0) != "RIFF" or tag(8) != "WAVE":
        raise _invalid(
            "WAV input must start with RIFF/WAVE (RF64 and non-WAV files "
            "are not supported)"
        )
    fmt: tuple[int, int, int, int, int, int] | None = None  # format,ch,rate,align,bits,sub
    data_chunk: tuple[int, int] | None = None
    off = 12
    while off + 8 <= n:
        chunk_tag = tag(off)
        (size,) = struct.unpack_from("<I", view, off + 4)
        body = off + 8
        if body + size > n:
            raise _invalid(
                f'Truncated WAV: chunk "{chunk_tag}" at offset {off} declares '
                f"{size} bytes but the file has {n}"
            )
        if chunk_tag == "fmt " and fmt is None:
            if size < 16:
                raise _invalid(
                    f"Malformed WAV fmt chunk: {size} bytes (minimum 16 required)"
                )
            audio_format, channels, sample_rate, _byte_rate, block_align, bits = (
                struct.unpack_from("<HHIIHH", view, body)
            )
            # WAVE_FORMAT_EXTENSIBLE SubFormat GUID first two bytes
            # (little-endian format tag) at fmt+24; 0 for plain fmt.
            (sub_format,) = (
                struct.unpack_from("<H", view, body + 24) if size >= 26 else (0,)
            )
            fmt = (audio_format, channels, sample_rate, block_align, bits, sub_format)
        elif chunk_tag == "data" and data_chunk is None:
            data_chunk = (body, size)
            break  # audio data found; trailing chunks (LIST etc.) are ignored
        off = body + size + (size % 2)
    if fmt is None:
        raise _invalid("WAV input has no fmt chunk")
    if data_chunk is None:
        raise _invalid("WAV input has no data chunk")

    audio_format, channels, sample_rate, block_align, bits, sub_format = fmt
    effective_format = sub_format if audio_format == 0xFFFE else audio_format
    if effective_format == 1:
        fmt_kind = "pcm"
    elif effective_format == 3:
        fmt_kind = "float"
    else:
        raise _invalid(
            f"Unsupported WAV audio format {effective_format} "
            f"(0x{effective_format:x}): supported formats are integer PCM "
            "(8/16/24/32-bit) and IEEE float (32/64-bit), optionally "
            "WAVE_FORMAT_EXTENSIBLE wrapping them"
        )
    bits_ok = bits in (8, 16, 24, 32) if fmt_kind == "pcm" else bits in (32, 64)
    if not bits_ok:
        raise _invalid(
            f"Unsupported WAV bit depth {bits} for {fmt_kind}: supported bit "
            f"depths are {'8/16/24/32 (PCM)' if fmt_kind == 'pcm' else '32/64 (float)'}"
        )
    if channels not in (1, 2):
        raise _invalid(
            f"Unsupported WAV channel count {channels}: supported channel "
            "counts are 1 (mono) and 2 (stereo, averaged to mono)"
        )
    if not (MIN_SAMPLE_RATE <= sample_rate <= MAX_SAMPLE_RATE):
        raise _invalid(
            f"Unsupported WAV sample rate {sample_rate} Hz: supported rates "
            f"are {MIN_SAMPLE_RATE}...{MAX_SAMPLE_RATE} Hz (resampled to "
            "48000 Hz; 48000 passes through)"
        )
    bytes_per_sample = bits // 8
    expected_align = bytes_per_sample * channels
    if block_align != expected_align:
        raise _invalid(
            f"Malformed WAV fmt chunk: blockAlign {block_align} does not "
            f"match {bits}-bit x {channels} channel(s) (expected {expected_align})"
        )
    data_start, data_len = data_chunk
    if data_len % block_align:
        raise _invalid(
            f"Malformed WAV data chunk: {data_len} bytes is not a multiple "
            f"of the block alignment ({block_align})"
        )
    input_frames = data_len // block_align

    mono = array("f", [0.0]) * input_frames
    scale = _PCM_SCALES.get(bits, 1.0)
    is_float = fmt_kind == "float"
    unpack_float = struct.Struct("<f").unpack_from
    unpack_double = struct.Struct("<d").unpack_from
    for f in range(input_frames):
        base = data_start + f * block_align
        if channels == 1:
            mono[f] = _decode_sample(view, base, is_float, bits, scale, unpack_float, unpack_double)
        else:
            left = _decode_sample(view, base, is_float, bits, scale, unpack_float, unpack_double)
            right = _decode_sample(
                view, base + bytes_per_sample, is_float, bits, scale,
                unpack_float, unpack_double,
            )
            mono[f] = (left + right) / 2
    for i, v in enumerate(mono):
        if not math.isfinite(v):
            raise _invalid(
                f"Decoded WAV samples must contain only finite values "
                f"(index {i} is {v})"
            )
    if sample_rate != SAMPLE_RATE:
        mono = _resample_linear_48000(mono, sample_rate)
    return DecodedWav(
        samples=mono,
        channels=channels,
        sample_rate=sample_rate,
        format=fmt_kind,
        bits_per_sample=bits,
        input_frames=input_frames,
    )


def _decode_sample(view, byte_off, is_float, bits, scale, unpack_float, unpack_double):
    """Decode one sample to float-range mono value before downmixing."""
    if is_float:
        return unpack_float(view, byte_off)[0] if bits == 32 else unpack_double(view, byte_off)[0]
    if bits == 8:  # unsigned PCM
        return (view[byte_off] - 128) / 128.0
    if bits == 16:
        return struct.unpack_from("<h", view, byte_off)[0] / scale
    if bits == 24:
        v = view[byte_off] | (view[byte_off + 1] << 8) | (view[byte_off + 2] << 16)
        if v >= 0x800000:
            v -= 0x1000000
        return v / scale
    # 32-bit signed PCM.
    return struct.unpack_from("<i", view, byte_off)[0] / scale


def _as_finite_f32(samples: Any, what: str) -> array:
    """Convert a sample sequence to finite ``array('f')`` or raise."""
    if isinstance(samples, (str, bytes, bytearray)):
        raise _invalid(f"{what} must be a sequence of floats (got {_type_name(samples)})")
    if isinstance(samples, array) and samples.typecode == "f":
        arr = samples
    else:
        try:
            arr = array("f", samples)  # type: ignore[arg-type]
        except (TypeError, ValueError, OverflowError) as exc:
            raise _invalid(
                f"{what} must be a sequence of floats (got {_type_name(samples)})"
            ) from exc
    for i, v in enumerate(arr):
        if not math.isfinite(v):
            raise _invalid(
                f"{what} must contain only finite values (index {i} is {v})"
            )
    return arr


def encode_wav(samples: Sequence[float] | array, *, format: str = "pcm16") -> bytes:
    """Encode mono samples as a canonical 48 kHz WAV file.

    ``format="pcm16"`` (default) clamps to [-1, 1] and rounds with
    JavaScript ``Math.round`` semantics; ``format="float32"`` writes
    raw IEEE samples (no clamping, bit-exact including ``-0.0``).
    Raises ``ChelseaError`` INVALID_ARGUMENT on bad samples/format
    (samples are validated first, mirroring the Node encoder).

    Example
    -------
    >>> data = encode_wav(array("f", [0.0, 0.5]), format="float32")
    >>> len(data)
    52
    """
    arr = _as_finite_f32(samples, "WAV output samples")
    return _encode_parts([arr], format)


def _encode_parts(parts: Sequence[array], format: str) -> bytes:
    """Encode pre-validated float32 parts as one canonical WAV file."""
    if format not in ("pcm16", "float32"):
        raise _invalid(
            f'Unsupported WAV output format "{format}": supported output '
            'formats are "pcm16" and "float32" (48 kHz mono)'
        )
    is_float = format == "float32"
    bytes_per_sample = 4 if is_float else 2
    total = sum(len(p) for p in parts)
    data_bytes = total * bytes_per_sample
    out = bytearray(44 + data_bytes)
    out[0:4] = b"RIFF"
    struct.pack_into("<I", out, 4, 36 + data_bytes)
    out[8:12] = b"WAVE"
    out[12:16] = b"fmt "
    struct.pack_into(
        "<IHHIIHH", out, 16, 16, 3 if is_float else 1, 1,
        SAMPLE_RATE, SAMPLE_RATE * bytes_per_sample,
        bytes_per_sample, bytes_per_sample * 8,
    )
    out[36:40] = b"data"
    struct.pack_into("<I", out, 40, data_bytes)
    off = 44
    if is_float:
        for part in parts:
            if part:
                raw = part.tobytes() if _little_endian() else _swapped_bytes(part)
                out[off : off + len(raw)] = raw
                off += len(raw)
    else:
        floor = math.floor
        little = _little_endian()
        for part in parts:
            if not part:
                continue
            # List-comp + array('h') is markedly faster than per-sample
            # struct.pack_into; values are identical (JS rounding inlined).
            vals = array(
                "h",
                [
                    floor(((-1.0 if v < -1.0 else (1.0 if v > 1.0 else v)) * 32767) + 0.5)
                    for v in part
                ],
            )
            if not little:
                vals.byteswap()
            raw = vals.tobytes()
            out[off : off + len(raw)] = raw
            off += len(raw)
    return bytes(out)


def _little_endian() -> bool:
    return sys.byteorder == "little"


def _swapped_bytes(part: array) -> bytes:
    swapped = array("f", part)
    swapped.byteswap()
    return swapped.tobytes()


def _normalize_convert_options(
    output_format: str | None, drop_finish_tail: bool | None, pipeline_depth: Any
) -> tuple[str, bool, int]:
    """Validate + normalize ``convert_wav`` options (Node parity)."""
    fmt = "pcm16" if output_format is None else output_format
    if fmt not in ("pcm16", "float32"):
        raise _invalid(
            f'Unsupported WAV output format "{output_format}": supported '
            'output formats are "pcm16" and "float32" (48 kHz mono)'
        )
    depth = DEFAULT_PIPELINE_DEPTH if pipeline_depth is None else pipeline_depth
    if type(depth) is not int or not (1 <= depth <= 64):
        raise _invalid(
            f"convert_wav pipeline_depth must be an integer in 1...64 "
            f"(got {pipeline_depth!r})"
        )
    return fmt, False if drop_finish_tail is None else bool(drop_finish_tail), depth


def convert_wav(
    handle: SyncHandleLike,
    data: bytes | bytearray | memoryview,
    *,
    output_format: str | None = "pcm16",
    drop_finish_tail: bool | None = False,
    pipeline_depth: int | None = DEFAULT_PIPELINE_DEPTH,
) -> ConvertWavResult:
    """Convert a complete WAV file offline through a synchronous handle.

    Decode -> (downmix/resample to 48 kHz mono) -> frame pipeline ->
    encode. ``data`` is complete WAV bytes (e.g. from
    ``pathlib.Path.read_bytes()``); caller file IO is outside this
    API. No real-time pacing is applied. Output length is
    engine-native (lookahead + drain tail), never promised equal to
    input length. The handle is ``reset()`` first and left in the
    finished state; call ``convert_wav`` again (it resets itself) or
    ``reset()`` before direct reuse. Implemented on the shared
    :class:`~chelsea_core.stream.FrameProcessor` with the ``"pad"``
    final-frame policy, so parity with streaming/direct framing is
    structural. ``pipeline_depth`` is validated but has no effect in
    Python (see module docstring). On error the handle's streaming
    state is unspecified; ``reset()`` before reuse.

    Args:
        handle: Chelsea handle with ``process``/``finish``/``reset``.
        data: Complete WAV file bytes (bytes-like).
        output_format: ``"pcm16"`` (default) or ``"float32"``.
        drop_finish_tail: Skip the engine ``finish()`` tail.
        pipeline_depth: Integer 1-64, validated for parity (no effect).

    Returns:
        :class:`ConvertWavResult` with ``wav`` bytes, ``timings``,
        and ``stats``.

    Raises:
        ChelseaError: INVALID_ARGUMENT on unsupported input/options;
            INVALID_STATE/INTERNAL from the engine.

    Example
    -------
    >>> result = convert_wav(eng, raw_bytes)  # doctest: +SKIP
    >>> pathlib.Path("out.wav").write_bytes(result.wav)  # doctest: +SKIP
    """
    t_all = time.perf_counter()
    assert_sync_handle(handle, "convert_wav")
    t_io = time.perf_counter()
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise _invalid(f"convert_wav input must be WAV bytes (got {_type_name(data)})")
    raw = bytes(data)
    io_ms = (time.perf_counter() - t_io) * 1000.0

    t_decode = time.perf_counter()
    decoded = decode_wav(raw)
    decode_ms = (time.perf_counter() - t_decode) * 1000.0
    samples = decoded.samples

    t_init = time.perf_counter()
    out_format, drop_tail, _depth = _normalize_convert_options(
        output_format, drop_finish_tail, pipeline_depth
    )
    handle.reset()
    init_ms = (time.perf_counter() - t_init) * 1000.0

    t_convert = time.perf_counter()
    processor = FrameProcessor(
        handle, final_frame_policy="pad", allow_finish_tail=not drop_tail
    )
    parts: list[array] = []
    parts.extend(processor.push(samples))
    parts.extend(processor.flush())
    convert_ms = (time.perf_counter() - t_convert) * 1000.0

    t_encode = time.perf_counter()
    wav_bytes = _encode_parts(parts, out_format)
    encode_ms = (time.perf_counter() - t_encode) * 1000.0

    output_samples = sum(len(p) for p in parts)
    output_seconds = output_samples / SAMPLE_RATE
    frame_count = -(-len(samples) // FRAME_SAMPLES)  # ceil, 0 for empty
    return ConvertWavResult(
        wav=wav_bytes,
        timings=ConvertWavTimings(
            io_ms=io_ms,
            decode_ms=decode_ms,
            init_ms=init_ms,
            convert_ms=convert_ms,
            encode_ms=encode_ms,
            total_ms=(time.perf_counter() - t_all) * 1000.0,
        ),
        stats=ConvertWavStats(
            input_sample_rate=decoded.sample_rate,
            input_channels=decoded.channels,
            input_format_bits=decoded.bits_per_sample,
            input_frames=decoded.input_frames,
            input_samples=len(samples),
            frames=frame_count,
            output_samples=output_samples,
            output_seconds=output_seconds,
            rtf=convert_ms / (output_seconds * 1000.0) if output_seconds > 0 else 0.0,
            finish_tail_kept=not drop_tail,
        ),
    )
