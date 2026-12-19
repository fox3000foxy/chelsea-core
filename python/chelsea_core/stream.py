"""Synchronous streaming adapters over a Chelsea handle (phase 6).

Python equivalent of the Node phase-5 Web Streams adapters
(``lib/stream.cjs``), using the same ctypes/C-ABI handle with no
duplicated inference: this module only frames, buffers, and paces.

Two shapes are provided over one shared frame processor:

- :class:`FrameProcessor` / :func:`stream_samples` -- float samples
  in, float samples out (mono 48 kHz). Input chunks may be any size;
  samples are reassembled into 960-sample frames.
- :class:`PcmFrameProcessor` / :func:`stream_pcm` -- the same
  pipeline over an explicit byte format: little-endian float32,
  mono, 48 kHz (``f32le``) in and out. Byte chunks may split
  samples; partial samples are carried across chunks. Encoding is
  bit-exact, including ``-0.0`` (the sign bit round-trips).

Buffering, bounded memory, and backpressure
------------------------------------------
This is a *pull* pipeline: the processors yield one engine output at
a time and the input iterator for :func:`stream_samples` /
:func:`stream_pcm` is only advanced when the consumer asks for the
next output, so there is no unbounded queueing (the synchronous
analogue of the Node adapters' readable-side backpressure). Memory
held by a processor is bounded regardless of stream length:

- fewer than 960 samples are carried between ``push()`` calls,
- at most one 960-sample frame is materialised at a time, and
- at most 3 incomplete f32le bytes are carried by the PCM adapter.

A single very large ``push()``/chunk is the caller's own allocation;
the processor copies only one frame at a time out of it and retains
nothing beyond the sub-frame carry described above.

Final partial frame (flush) policy
----------------------------------
Samples left over at end-of-stream (fewer than 960) are handled per
``final_frame_policy``:

- ``"pad"`` (default): zero-pad to a full frame and process it.
- ``"truncate"``: drop the partial frame.
- ``"error"``: raise ``ChelseaError`` INVALID_ARGUMENT.

For the PCM adapter the same policy first applies to a trailing
partial sample (1-3 bytes): ``"pad"`` zero-fills the missing bytes
(yielding a sample bit-padded at the byte level, so prefer
``"error"`` in strict pipelines), ``"truncate"`` drops the bytes,
``"error"`` rejects the flush.

Output length policy (explicit)
-------------------------------
The engine is stateful with lookahead: early ``process()`` calls may
return no output, later calls return variable-length output, and
``finish()`` appends a drain tail (1.2 s of zero padding inside the
engine). Output length is therefore engine-native, **not** equal to
input length:

- With ``allow_finish_tail=True`` (default) the consumer receives
  every ``process()`` output plus the ``finish()`` tail, in order.
  This is identical to driving the frame API directly.
- With ``allow_finish_tail=False`` the ``finish()`` call (and its
  tail) is skipped entirely; output ends with the last ``process()``
  output and loses roughly the last second of lookahead audio.

Cancellation and lifecycle
--------------------------
Calling ``cancel()`` on a processor (or closing/breaking out of a
:func:`stream_samples`/:func:`stream_pcm` generator, which cancels
its processor) stops the pipeline: no further frames are issued,
later ``push()`` calls raise INVALID_STATE, and ``flush()`` returns
``[]`` without touching the engine. The underlying handle is **not**
closed and **not** reset; call ``reset()`` on it before reuse.
Engine errors (including a closed handle) propagate as
``ChelseaError`` and are recorded: later pushes re-raise the same
error. A processor is single-use: after ``flush()`` create a new one
(and ``reset()`` the handle) for a new program. Neither processor
resets the handle at construction -- mirror of the Node adapters;
callers that need a clean slate call ``reset()`` first (as
:func:`chelsea_core.wav.convert_wav` does).

Handles are accepted structurally: any object whose
``process``/``finish``/``reset`` are callable works (a real
``ChelseaAudio`` or a test fake). The optional ``on_frame`` hook is
called immediately before each frame is handed to the engine; the
frame is an ``array('f')`` copy owned by the processor, valid only
during the call (do not retain it). Throwing from the hook errors
the processor.

Examples
--------
>>> from array import array
>>> class Echo:  # doctest: +SKIP
...     def process(self, frame): return [v * 2 for v in frame]
...     def finish(self): return [7.0, 8.0, 9.0]
...     def reset(self): pass
>>> chunks = [array("f", [0.5] * 480), array("f", [0.5] * 480)]
>>> out = list(stream_samples(Echo(), chunks))  # doctest: +SKIP
"""

from __future__ import annotations

import inspect
import math
import sys
from array import array
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from ._core import (
    CHELSEA_ERR_INVALID_ARGUMENT,
    CHELSEA_ERR_INVALID_STATE,
    FRAME_SAMPLES,
    ChelseaError,
)

__all__ = [
    "FRAME_SAMPLES",
    "FinalFramePolicy",
    "TransformOptions",
    "SyncHandleLike",
    "FrameProcessor",
    "PcmFrameProcessor",
    "stream_samples",
    "stream_pcm",
    "normalize_transform_options",
    "encode_f32le",
    "decode_f32le",
]

#: End-of-stream handling of a final partial frame (and, for the PCM
#: adapter, of a trailing partial sample).
FinalFramePolicy = Literal["pad", "truncate", "error"]


class SyncHandleLike(Protocol):
    """Structural contract for synchronous streaming handles.

    Satisfied by :class:`chelsea_core._core.ChelseaAudio` instances
    (and by test fakes). ``process`` must accept exactly 960 samples
    and return the engine output sequence; ``finish`` drains the
    tail; ``reset`` clears streaming state.
    """

    def process(self, frame: Sequence[float]) -> Sequence[float]:  # pragma: no cover - protocol
        ...

    def finish(self) -> Sequence[float]:  # pragma: no cover - protocol
        ...

    def reset(self) -> None:  # pragma: no cover - protocol
        ...


@dataclass(frozen=True)
class TransformOptions:
    """Normalized options shared by the streaming processors.

    Attributes:
        on_frame: Optional hook called (synchronously, for the sync
            processors) immediately before each frame is handed to
            the engine. The frame is valid only during the call.
        final_frame_policy: ``"pad"`` (default), ``"truncate"``, or
            ``"error"`` for a final partial frame / partial sample.
        allow_finish_tail: When true (default), ``flush()`` calls
            ``finish()`` and includes its drain tail.
    """

    on_frame: Callable[[array], Any] | None = None
    final_frame_policy: FinalFramePolicy = "pad"
    allow_finish_tail: bool = True


def _invalid(message: str) -> ChelseaError:
    """Build an INVALID_ARGUMENT ChelseaError."""
    return ChelseaError(CHELSEA_ERR_INVALID_ARGUMENT, message)


def _invalid_state(message: str) -> ChelseaError:
    """Build an INVALID_STATE ChelseaError."""
    return ChelseaError(CHELSEA_ERR_INVALID_STATE, message)


def _cancelled_error() -> ChelseaError:
    """Error used to reject work after cancellation (Node parity)."""
    return _invalid_state("Stream cancelled by the reader")


def normalize_transform_options(
    on_frame: Callable[[array], Any] | None = None,
    final_frame_policy: str | None = "pad",
    allow_finish_tail: bool | None = True,
) -> TransformOptions:
    """Validate and normalize stream-adapter options.

    ``None`` for ``final_frame_policy``/``allow_finish_tail`` selects
    the defaults (``"pad"``/``True``), mirroring the Node ``??``
    semantics. Raises ``ChelseaError`` INVALID_ARGUMENT on bad values.
    """
    if on_frame is not None and not callable(on_frame):
        raise _invalid("Stream option on_frame must be callable")
    policy = "pad" if final_frame_policy is None else final_frame_policy
    if policy not in ("pad", "truncate", "error"):
        raise _invalid(
            'Stream option final_frame_policy must be "pad", "truncate", or '
            f'"error" (got {final_frame_policy!r})'
        )
    return TransformOptions(
        on_frame=on_frame,
        final_frame_policy=policy,  # type: ignore[arg-type]
        allow_finish_tail=True if allow_finish_tail is None else bool(allow_finish_tail),
    )


def assert_sync_handle(handle: Any, what: str) -> None:
    """Require callable ``process``/``finish``/``reset`` (INVALID_ARGUMENT)."""
    for name in ("process", "finish", "reset"):
        if not callable(getattr(handle, name, None)):
            raise _invalid(
                f"{what} requires a Chelsea handle with process/finish/reset "
                f"methods (got {type(handle).__name__})"
            )


def _as_float_array(samples: Any, what: str) -> array:
    """Convert an accepted sample sequence to ``array('f')``, validating.

    Accepted: ``array('f')`` (used as-is, no copy), other numeric
    sequences (``list``/``tuple`` of floats/ints), and float
    memoryviews. ``str``/``bytes``/``bytearray`` and non-f32
    memoryviews are rejected with INVALID_ARGUMENT, as is the first
    non-finite sample (named by index).
    """
    if isinstance(samples, (str, bytes, bytearray)):
        raise _invalid(
            f"{what} must be a sequence of floats (got {type(samples).__name__})"
        )
    if isinstance(samples, array) and samples.typecode == "f":
        arr = samples
    elif isinstance(samples, memoryview):
        if samples.format not in (None, "f"):
            raise _invalid(
                f"{what} must be a float32 sequence (got memoryview format "
                f"{samples.format!r}); decode bytes with decode_f32le first"
            )
        try:
            arr = array("f", samples)
        except (TypeError, ValueError, OverflowError) as exc:
            raise _invalid(
                f"{what} must be a sequence of floats (got memoryview)"
            ) from exc
    else:
        try:
            arr = array("f", samples)  # type: ignore[arg-type]
        except (TypeError, ValueError, OverflowError) as exc:
            raise _invalid(
                f"{what} must be a sequence of floats "
                f"(got {type(samples).__name__})"
            ) from exc
    _assert_finite(arr, what)
    return arr


def _assert_finite(arr: array, what: str) -> None:
    """Raise INVALID_ARGUMENT naming the first non-finite sample."""
    for i, v in enumerate(arr):
        if not math.isfinite(v):
            raise _invalid(
                f"{what} must contain only finite values (index {i} is {v})"
            )


def _output_array(out: Any) -> array | None:
    """Copy an engine output sequence to a fresh ``array('f')``.

    Empty outputs return ``None`` (dropped, as in the Node adapter).
    Engine output is trusted and not finite-checked, mirroring Node.
    """
    if out is None:
        return None
    if isinstance(out, array) and out.typecode == "f":
        arr = array("f", out)
    else:
        arr = array("f", out)
    return arr if len(arr) else None


def encode_f32le(samples: Sequence[float] | array) -> bytes:
    """Encode samples as little-endian float32 bytes (bit-exact, incl. ``-0.0``).

    A fresh ``bytes`` object is returned. On a little-endian host
    this is a direct ``array.tobytes()``; the sign bit of ``-0.0``
    survives because no arithmetic or ``or 0`` normalization is done.
    """
    arr = samples if (isinstance(samples, array) and samples.typecode == "f") else array("f", samples)  # type: ignore[arg-type]
    if sys.byteorder == "little":
        return arr.tobytes()
    swapped = array("f", arr)
    swapped.byteswap()
    return swapped.tobytes()


def decode_f32le(data: bytes | bytearray | memoryview) -> array:
    """Decode little-endian float32 bytes to a fresh ``array('f')``.

    The byte length must be a multiple of 4 (partial samples are the
    PCM adapter's carry concern, not this helper's). Finite-ness is
    *not* checked here; the processors validate before the engine.
    """
    raw = bytes(data)
    if len(raw) % 4:
        raise _invalid(
            f"f32le data length {len(raw)} is not a multiple of 4 bytes"
        )
    arr = array("f")
    arr.frombytes(raw)
    if sys.byteorder != "little":
        arr.byteswap()
    return arr


class FrameProcessor:
    """Serial synchronous frame processor (shared streaming core).

    Owns the sub-960-sample carry buffer and the terminal-state
    flags; ``push()`` processes every complete frame in order and
    returns the engine outputs for them (empty outputs dropped).
    See the module docstring for the full contract.

    Args:
        handle: Object with callable ``process``/``finish``/``reset``.
        on_frame: Optional synchronous hook called with each
            960-sample ``array('f')`` immediately before ``process``.
            Returning an awaitable is an INVALID_ARGUMENT (use the
            async adapter for async hooks).
        final_frame_policy: ``"pad"``/``"truncate"``/``"error"``.
        allow_finish_tail: Include the ``finish()`` tail at flush.

    Raises:
        ChelseaError: INVALID_ARGUMENT on a bad handle/options.
    """

    def __init__(
        self,
        handle: SyncHandleLike,
        *,
        on_frame: Callable[[array], Any] | None = None,
        final_frame_policy: str | None = "pad",
        allow_finish_tail: bool | None = True,
    ):
        assert_sync_handle(handle, "FrameProcessor")
        self._opts = normalize_transform_options(
            on_frame, final_frame_policy, allow_finish_tail
        )
        self._handle = handle
        self._pending = array("f")
        self._failure: BaseException | None = None
        self._cancelled = False
        self._finished = False

    @property
    def options(self) -> TransformOptions:
        """Normalized adapter options."""
        return self._opts

    @property
    def failed(self) -> bool:
        """True once the processor has failed (terminal)."""
        return self._failure is not None

    @property
    def cancelled(self) -> bool:
        """True after :meth:`cancel`."""
        return self._cancelled

    @property
    def finished(self) -> bool:
        """True once :meth:`flush` has run."""
        return self._finished

    @property
    def pending_samples(self) -> int:
        """Samples carried toward the next frame (always < 960 between pushes)."""
        return len(self._pending)

    def _record_failure(self, exc: BaseException) -> None:
        if self._failure is None:
            self._failure = exc

    def _check_pushable(self) -> None:
        if self._failure is not None:
            raise self._failure  # type: ignore[misc]
        if self._cancelled:
            raise _cancelled_error()
        if self._finished:
            raise _invalid_state("Cannot write to a finished stream")

    def _run_frame(self, frame: array, outputs: list[array]) -> bool:
        """Hook + engine for one frame. Returns False if cancelled pre-engine."""
        if self._opts.on_frame is not None:
            result = self._opts.on_frame(frame)
            if inspect.isawaitable(result):
                close = getattr(result, "close", None)
                if callable(close):
                    close()
                raise _invalid(
                    "on_frame for the synchronous processor must be "
                    "synchronous (use the async adapter for async hooks)"
                )
        if self._cancelled or self._failure is not None:
            return False
        out = self._handle.process(frame)
        if self._cancelled or self._failure is not None:
            return True  # processed, but output dropped (Node parity)
        arr = _output_array(out)
        if arr is not None:
            outputs.append(arr)
        return True

    def push(self, samples: Any) -> list[array]:
        """Queue samples; process every complete frame in order.

        Arbitrary lengths are accepted (including 0); the remainder
        (< 960 samples) is carried to the next push/flush. Returns
        the engine outputs for the frames completed by this push, in
        order. Raises the first engine/validation error, or
        INVALID_STATE after cancellation/failure/finish.
        """
        self._check_pushable()
        data = _as_float_array(samples, "Stream chunk")
        outputs: list[array] = []
        offset = 0
        try:
            if self._pending:
                need = FRAME_SAMPLES - len(self._pending)
                take = min(need, len(data))
                if take < need:
                    self._pending = self._pending + data
                    return outputs
                frame = self._pending + data[:take]
                self._pending = array("f")
                offset = take
                processed = self._run_frame(frame, outputs)
                if self._cancelled:
                    self._pending = data[offset:]
                    err = _cancelled_error()
                    self._record_failure(err)
                    raise err
                if not processed and self._failure is not None:
                    raise self._failure  # type: ignore[misc]
            while len(data) - offset >= FRAME_SAMPLES:
                frame = data[offset : offset + FRAME_SAMPLES]
                processed = self._run_frame(frame, outputs)
                if self._cancelled:
                    self._pending = array("f", data[offset:])
                    err = _cancelled_error()
                    self._record_failure(err)
                    raise err
                if not processed and self._failure is not None:
                    raise self._failure  # type: ignore[misc]
                offset += FRAME_SAMPLES
            self._pending = array("f", data[offset:])
            return outputs
        except BaseException as exc:
            if not isinstance(exc, (KeyboardInterrupt, SystemExit)):
                self._record_failure(exc)
            raise

    def flush(self) -> list[array]:
        """End-of-stream: final-partial policy, then the finish tail.

        Idempotent: a second call returns ``[]``. After cancellation
        returns ``[]`` silently (Node parity). Raises the recorded
        failure, or INVALID_ARGUMENT for policy ``"error"`` with a
        partial frame pending (the finish tail is then not run).
        """
        if self._finished:
            return []
        self._finished = True
        if self._cancelled:
            return []
        if self._failure is not None:
            raise self._failure  # type: ignore[misc]
        outputs: list[array] = []
        try:
            if self._pending:
                if self._opts.final_frame_policy == "error":
                    raise _invalid(
                        f"Final partial frame of {len(self._pending)} sample(s) "
                        'at end of stream (finalFramePolicy "error")'
                    )
                if self._opts.final_frame_policy == "pad":
                    frame = array("f", [0.0]) * FRAME_SAMPLES
                    frame[: len(self._pending)] = self._pending
                    self._pending = array("f")
                    self._run_frame(frame, outputs)
                    if self._cancelled:
                        return []
                    if self._failure is not None:
                        raise self._failure  # type: ignore[misc]
                else:  # truncate
                    self._pending = array("f")
            if self._opts.allow_finish_tail and not self._cancelled:
                arr = _output_array(self._handle.finish())
                if arr is not None and not self._cancelled:
                    outputs.append(arr)
            return outputs
        except BaseException as exc:
            if not isinstance(exc, (KeyboardInterrupt, SystemExit)):
                self._record_failure(exc)
            raise

    def cancel(self) -> None:
        """Stop the pipeline without closing/resetting the handle. Idempotent."""
        self._cancelled = True


class PcmFrameProcessor:
    """f32le byte adapter over a :class:`FrameProcessor`.

    Bytes in/out are little-endian float32 mono 48 kHz. Partial
    samples (0-3 bytes) carry across :meth:`push_bytes` calls and
    are resolved at :meth:`flush` per the final-frame policy.
    Output byte chunks correspond 1:1 to engine output chunks.

    Args:
        handle: Same structural contract as :class:`FrameProcessor`.
        on_frame: Optional synchronous per-frame hook (see
            :class:`FrameProcessor`).
        final_frame_policy: ``"pad"``/``"truncate"``/``"error"`` --
            applies first to a trailing partial sample, then to a
            trailing partial frame.
        allow_finish_tail: Include the ``finish()`` tail at flush.
    """

    def __init__(
        self,
        handle: SyncHandleLike,
        *,
        on_frame: Callable[[array], Any] | None = None,
        final_frame_policy: str | None = "pad",
        allow_finish_tail: bool | None = True,
    ):
        self._processor = FrameProcessor(
            handle,
            on_frame=on_frame,
            final_frame_policy=final_frame_policy,
            allow_finish_tail=allow_finish_tail,
        )
        self._byte_carry = b""

    @property
    def options(self) -> TransformOptions:
        """Normalized adapter options (shared with the inner processor)."""
        return self._processor.options

    @property
    def failed(self) -> bool:
        """True once the inner processor has failed (terminal)."""
        return self._processor.failed

    @property
    def cancelled(self) -> bool:
        """True after :meth:`cancel`."""
        return self._processor.cancelled

    @property
    def finished(self) -> bool:
        """True once :meth:`flush` has run."""
        return self._processor.finished

    @property
    def pending_bytes(self) -> int:
        """Trailing incomplete-sample bytes carried over (always < 4)."""
        return len(self._byte_carry)

    def push_bytes(self, data: bytes | bytearray | memoryview) -> list[bytes]:
        """Decode whole f32le samples from ``data`` (+ carry) and process.

        Byte chunks may split samples at any boundary. Non-finite
        decoded samples raise INVALID_ARGUMENT before any engine
        call. Returns f32le-encoded engine outputs, in order.
        """
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise _invalid(
                f"PCM chunks must be bytes-like (got {type(data).__name__})"
            )
        raw = bytes(data)
        if self._byte_carry:
            raw = self._byte_carry + raw
        sample_count = len(raw) // 4
        self._byte_carry = raw[sample_count * 4 :]
        if sample_count == 0:
            return []
        samples = decode_f32le(raw[: sample_count * 4])
        _assert_finite(samples, "PCM stream samples")
        return [encode_f32le(o) for o in self._processor.push(samples)]

    def flush(self) -> list[bytes]:
        """Resolve a trailing partial sample per policy, then flush.

        Policy ``"error"`` with 1-3 trailing bytes raises before the
        finish tail runs. Policy ``"pad"`` zero-fills the missing
        bytes (bit-padded sample). Returns f32le-encoded outputs.
        """
        outputs: list[bytes] = []
        if self._byte_carry:
            if self.options.final_frame_policy == "error":
                raise _invalid(
                    f"Truncated f32le sample at end of PCM stream "
                    f"({len(self._byte_carry)} trailing byte(s), "
                    'finalFramePolicy "error")'
                )
            if self.options.final_frame_policy == "pad":
                padded = self._byte_carry.ljust(4, b"\x00")
                self._byte_carry = b""
                samples = decode_f32le(padded)
                _assert_finite(samples, "PCM stream samples")
                outputs.extend(
                    encode_f32le(o) for o in self._processor.push(samples)
                )
            else:  # truncate
                self._byte_carry = b""
        outputs.extend(encode_f32le(o) for o in self._processor.flush())
        return outputs

    def cancel(self) -> None:
        """Stop the pipeline without closing/resetting the handle. Idempotent."""
        self._processor.cancel()


def stream_samples(
    handle: SyncHandleLike,
    chunks: Iterable[Any],
    *,
    on_frame: Callable[[array], Any] | None = None,
    final_frame_policy: str | None = "pad",
    allow_finish_tail: bool | None = True,
) -> Iterator[array]:
    """Stream arbitrary-size float chunks through a handle, lazily.

    Yields engine output chunks (``array('f')``, engine-native
    lengths, in order) as the consumer pulls them; ``chunks`` is
    advanced only on demand (pull backpressure, bounded memory --
    see module docstring). Handle/option validation happens eagerly
    at call time (Node-factory parity); input validation and engine
    errors surface during iteration. Closing the returned generator
    (or breaking out and closing it) cancels the pipeline without
    closing/resetting the handle; no finish tail is emitted then.

    Example
    -------
    >>> from array import array  # doctest: +SKIP
    >>> for out in stream_samples(eng, chunks):  # doctest: +SKIP
    ...     sink.write(out.tobytes())
    """
    processor = FrameProcessor(
        handle,
        on_frame=on_frame,
        final_frame_policy=final_frame_policy,
        allow_finish_tail=allow_finish_tail,
    )

    def _generate() -> Iterator[array]:
        try:
            for chunk in chunks:
                yield from processor.push(chunk)
            yield from processor.flush()
        except BaseException:
            processor.cancel()
            raise

    return _generate()


def stream_pcm(
    handle: SyncHandleLike,
    chunks: Iterable[bytes | bytearray | memoryview],
    *,
    on_frame: Callable[[array], Any] | None = None,
    final_frame_policy: str | None = "pad",
    allow_finish_tail: bool | None = True,
) -> Iterator[bytes]:
    """Stream f32le byte chunks through a handle, lazily.

    Byte chunks may split samples at any boundary. Yields f32le
    ``bytes`` chunks (1:1 with engine outputs). Cancellation,
    validation, and lifecycle match :func:`stream_samples`.

    Example
    -------
    >>> for out in stream_pcm(eng, byte_chunks):  # doctest: +SKIP
    ...     socket.sendall(out)
    """
    processor = PcmFrameProcessor(
        handle,
        on_frame=on_frame,
        final_frame_policy=final_frame_policy,
        allow_finish_tail=allow_finish_tail,
    )

    def _generate() -> Iterator[bytes]:
        try:
            for chunk in chunks:
                yield from processor.push_bytes(chunk)
            yield from processor.flush()
        except BaseException:
            processor.cancel()
            raise

    return _generate()
