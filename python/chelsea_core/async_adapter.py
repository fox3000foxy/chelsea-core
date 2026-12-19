"""Asyncio adapter for Chelsea handles and streaming (phase 6).

Python equivalent of the Node async ``Chelsea`` worker handle plus
the frame processor behind its Web Streams adapters. The native
ctypes handle is synchronous and must be used from one thread at a
time, so the async surface serializes calls per handle (an
``asyncio.Lock``, FIFO) and offloads each native call with
``asyncio.to_thread`` -- the event loop never blocks on inference,
and distinct handles may still run concurrently on the thread pool.

Provided here:

- :class:`AsyncChelseaHandle` -- wraps a synchronous handle with
  awaitable ``process``/``finish``/``reset``/``close`` (idempotent
  close; calls after close raise INVALID_STATE without touching
  native state; ``close()`` drains in-flight work first, and calls
  queued behind an in-flight call then reject INVALID_STATE --
  the analogue of closing the Node handle mid-stream).
- :class:`AsyncFrameProcessor` / :class:`AsyncPcmFrameProcessor` --
  the Node ``createFrameProcessor`` contract in asyncio form:
  arbitrary chunk buffering into 960-sample frames, ``on_frame``
  hook awaited before each engine call, final-partial policies,
  optional finish tail, cancellation that drops in-flight output
  and rejects queued pushes with INVALID_STATE without closing the
  handle.
- :func:`astream_samples` / :func:`astream_pcm` -- async generators
  yielding engine outputs lazily as the consumer pulls (bounded
  memory in the consumer-facing sense: the input async iterator is
  advanced only on demand; processor carry stays < 960 samples /
  < 4 bytes exactly as in the synchronous processors).
- :func:`convert_wav_async` -- offline WAV conversion on an async
  handle with the same timings/stats shape as
  :func:`chelsea_core.wav.convert_wav`.

Duck-typed async handles (any object with awaitable
``process``/``finish``/``reset``, e.g. a test fake) are accepted by
the processors and generators, as are plain synchronous handles
(results that are not awaitable are used directly -- convenient,
but note they block the event loop, exactly like passing
``ChelseaSync`` to the Node adapters).

Cancellation: cancelling the task that drives a push/iteration
marks the processor cancelled; a native call already running in a
worker thread cannot be interrupted, so its output is dropped when
it returns and no further engine calls are issued. The underlying
handle is not closed; ``reset()`` it before reuse. Awaiting-task
cancellation (``asyncio.CancelledError``) always propagates.

Examples
--------
>>> async def main() -> None:  # doctest: +SKIP
...     eng = await AsyncChelseaHandle.create("path/to/models", emb)
...     async for out in astream_pcm(eng, byte_chunks):
...         sink.write(out)
"""

from __future__ import annotations

import asyncio
import inspect
import time
from array import array
from collections.abc import AsyncIterable, Callable
from typing import Any

from ._core import (
    FRAME_SAMPLES,
    ChelseaAudio,
    ChelseaError,
)
from .stream import (
    TransformOptions,
    _assert_finite,
    _as_float_array,
    _cancelled_error,
    _invalid,
    _invalid_state,
    _output_array,
    decode_f32le,
    encode_f32le,
    normalize_transform_options,
)
from .wav import (
    DecodedWav,
    ConvertWavResult,
    ConvertWavStats,
    ConvertWavTimings,
    SAMPLE_RATE,
    _encode_parts,
    _normalize_convert_options,
    _type_name,
    decode_wav,
)

__all__ = [
    "AsyncChelseaHandle",
    "AsyncFrameProcessor",
    "AsyncPcmFrameProcessor",
    "astream_samples",
    "astream_pcm",
    "convert_wav_async",
]


async def _await_if_needed(value: Any) -> Any:
    """Await ``value`` when awaitable, else return it (duck-typed handles)."""
    if inspect.isawaitable(value):
        return await value
    return value


def _assert_async_handle(handle: Any, what: str) -> None:
    """Require callable ``process``/``finish``/``reset`` (INVALID_ARGUMENT)."""
    for name in ("process", "finish", "reset"):
        if not callable(getattr(handle, name, None)):
            raise _invalid(
                f"{what} requires a Chelsea handle with process/finish/reset "
                f"methods (got {_type_name(handle)})"
            )


class AsyncChelseaHandle:
    """Asyncio wrapper serializing one synchronous handle on a thread pool.

    ``process``/``finish``/``reset`` are ``async`` and run the native
    call via ``asyncio.to_thread`` under a per-handle FIFO lock, so
    concurrent awaiters execute in issue order and the native handle
    is never touched from two threads at once. ``close()`` is
    idempotent: it marks the handle closed immediately (new calls
    raise INVALID_STATE without touching native state), waits for
    the in-flight call to settle, then closes the sync handle in a
    worker thread. Calls queued behind the in-flight call re-check
    the closed flag after acquiring the lock and reject
    INVALID_STATE -- mirroring the Node close-mid-stream behaviour
    at the processor level. Use as an async context manager, or
    call ``await close()`` explicitly.

    Example
    -------
    >>> eng = await AsyncChelseaHandle.create(models, emb)  # doctest: +SKIP
    >>> y = await eng.process(frame)  # doctest: +SKIP
    >>> await eng.close()  # doctest: +SKIP
    """

    def __init__(self, sync_handle: Any):
        for name in ("process", "finish", "reset", "close"):
            if not callable(getattr(sync_handle, name, None)):
                raise _invalid(
                    "AsyncChelseaHandle requires a synchronous Chelsea "
                    f"handle (missing {name} on {type(sync_handle).__name__})"
                )
        self._handle = sync_handle
        self._lock = asyncio.Lock()
        self._closed = False
        self._closing: asyncio.Task | None = None

    @classmethod
    async def create(
        cls,
        models: Any,
        target: Any,
        *,
        lib: Any = None,
    ) -> "AsyncChelseaHandle":
        """Create the sync handle in a worker thread, then wrap it.

        Mirror of ``Chelsea.create()``: model loading may block, so
        construction runs via ``asyncio.to_thread``. Raises
        ``ChelseaError`` synchronously (as an awaitable failure)
        on bad arguments; nothing is created.
        """

        def _make() -> ChelseaAudio:
            return ChelseaAudio(models, target, lib=lib)

        return cls(await asyncio.to_thread(_make))

    @property
    def closed(self) -> bool:
        """True once ``close()`` has begun."""
        return self._closed

    @property
    def sync_handle(self) -> Any:
        """The wrapped synchronous handle (escape hatch; prefer async)."""
        return self._handle

    def _ensure_open(self) -> None:
        if self._closed:
            raise _invalid_state("Closed AsyncChelseaHandle")

    async def process(self, frame: Any) -> Any:
        """Process one 960-sample frame in a worker thread (serialized)."""
        self._ensure_open()
        async with self._lock:
            self._ensure_open()
            return await asyncio.to_thread(self._handle.process, frame)

    async def finish(self) -> Any:
        """Drain the tail in a worker thread (serialized)."""
        self._ensure_open()
        async with self._lock:
            self._ensure_open()
            return await asyncio.to_thread(self._handle.finish)

    async def reset(self) -> None:
        """Reset streaming state in a worker thread (serialized)."""
        self._ensure_open()
        async with self._lock:
            self._ensure_open()
            await asyncio.to_thread(self._handle.reset)

    async def register_embedding(self, name: str, values: Any, overwrite: bool = False) -> None:
        """Register an in-memory embedding in a worker thread (serialized)."""
        self._ensure_open()
        async with self._lock:
            self._ensure_open()
            await asyncio.to_thread(self._handle.register_embedding, name, values, overwrite)

    async def register_embedding_file(
        self,
        name: str,
        path: Any,
        sha256: str | None = None,
        overwrite: bool = False,
    ) -> None:
        """Load + register an embedding file in a worker thread (serialized).

        Delegates to the sync handle's ``register_embedding_file``
        (shared C++ loader; see ``docs/embeddings.md``).
        """
        self._ensure_open()
        async with self._lock:
            self._ensure_open()
            await asyncio.to_thread(
                self._handle.register_embedding_file, name, path, sha256, overwrite)

    async def register_builtin_embedding(
        self,
        emb_id: str,
        overwrite: bool = False,
    ) -> None:
        """Register a built-in embedding in a worker thread (serialized).

        Delegates to the sync handle's ``register_builtin_embedding``
        (embedded C++ copy; see ``docs/embeddings.md``).
        """
        self._ensure_open()
        async with self._lock:
            self._ensure_open()
            await asyncio.to_thread(
                self._handle.register_builtin_embedding, emb_id, overwrite)

    async def close(self) -> None:
        """Idempotent close: drain in-flight work, then destroy natively."""
        if self._closing is not None:
            await self._closing
            return
        self._closed = True

        async def _close() -> None:
            async with self._lock:
                await asyncio.to_thread(self._handle.close)

        self._closing = asyncio.create_task(_close())
        await self._closing

    async def __aenter__(self) -> "AsyncChelseaHandle":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()


class AsyncFrameProcessor:
    """Serial asyncio frame processor (Node ``createFrameProcessor`` parity).

    ``push()`` calls are serialized with an internal FIFO lock, so
    concurrent pushes from several tasks process frames strictly in
    issue order and a chunk's await completes only after its frames
    ran -- the async analogue of the Node backpressure contract.
    ``on_frame`` may be sync or async. See
    :mod:`chelsea_core.stream` for the full policy contract.
    """

    def __init__(
        self,
        handle: Any,
        *,
        on_frame: Callable[[array], Any] | None = None,
        final_frame_policy: str | None = "pad",
        allow_finish_tail: bool | None = True,
    ):
        _assert_async_handle(handle, "AsyncFrameProcessor")
        self._opts = normalize_transform_options(
            on_frame, final_frame_policy, allow_finish_tail
        )
        self._handle = handle
        self._lock = asyncio.Lock()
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
        """True after :meth:`cancel` or driving-task cancellation."""
        return self._cancelled

    @property
    def finished(self) -> bool:
        """True once :meth:`flush` has run."""
        return self._finished

    @property
    def pending_samples(self) -> int:
        """Samples carried toward the next frame (always < 960 between pushes)."""
        return len(self._pending)

    def cancel(self) -> None:
        """Stop the pipeline without closing/resetting the handle. Idempotent."""
        self._cancelled = True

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

    async def _run_frame(self, frame: array, outputs: list[array]) -> None:
        if self._opts.on_frame is not None:
            await _await_if_needed(self._opts.on_frame(frame))
        if self._cancelled or self._failure is not None:
            return
        out = await _await_if_needed(self._handle.process(frame))
        if self._cancelled or self._failure is not None:
            return
        arr = _output_array(out)
        if arr is not None:
            outputs.append(arr)

    async def push(self, samples: Any) -> list[array]:
        """Queue samples; process every complete frame in order (serialized).

        Returns the engine outputs for frames completed by this
        push. Raises the first engine/validation error, or
        INVALID_STATE after cancellation/failure/finish.
        """
        self._check_pushable()
        data = _as_float_array(samples, "Stream chunk")
        outputs: list[array] = []
        try:
            async with self._lock:
                try:
                    self._check_pushable()
                    offset = 0
                    if len(self._pending) + len(data) < FRAME_SAMPLES and self._pending:
                        self._pending = self._pending + data
                        return outputs
                    if self._pending:
                        need = FRAME_SAMPLES - len(self._pending)
                        take = min(need, len(data))
                        frame = self._pending + data[:take]
                        self._pending = array("f")
                        offset = take
                        await self._run_frame(frame, outputs)
                        if self._cancelled:
                            self._pending = array("f", data[offset:])
                            err = _cancelled_error()
                            self._record_failure(err)
                            raise err
                    while len(data) - offset >= FRAME_SAMPLES:
                        frame = data[offset : offset + FRAME_SAMPLES]
                        await self._run_frame(frame, outputs)
                        if self._cancelled:
                            self._pending = array("f", data[offset:])
                            err = _cancelled_error()
                            self._record_failure(err)
                            raise err
                        offset += FRAME_SAMPLES
                    self._pending = array("f", data[offset:])
                    return outputs
                except asyncio.CancelledError:
                    self._cancelled = True
                    raise
                except BaseException as exc:
                    self._record_failure(exc)
                    raise
        except asyncio.CancelledError:
            # Cancelled while queued on the lock (never entered the body):
            # the pipeline is cancelled, so queued work rejects/drop.
            self._cancelled = True
            raise

    async def flush(self) -> list[array]:
        """End-of-stream under the lock: partial policy, then finish tail.

        Waits for queued/in-flight pushes (lock FIFO), mirroring the
        Node flush awaiting its work chain. Returns ``[]`` silently
        after cancellation; raises the recorded failure otherwise.
        """
        if self._finished:
            return []
        self._finished = True
        outputs: list[array] = []
        try:
            async with self._lock:
                if self._cancelled:
                    return []
                if self._failure is not None:
                    raise self._failure  # type: ignore[misc]
                if self._pending:
                    if self._opts.final_frame_policy == "error":
                        raise _invalid(
                            f"Final partial frame of {len(self._pending)} "
                            'sample(s) at end of stream (finalFramePolicy '
                            '"error")'
                        )
                    if self._opts.final_frame_policy == "pad":
                        frame = array("f", [0.0]) * FRAME_SAMPLES
                        frame[: len(self._pending)] = self._pending
                        self._pending = array("f")
                        await self._run_frame(frame, outputs)
                        if self._cancelled:
                            return []
                    else:  # truncate
                        self._pending = array("f")
                if self._opts.allow_finish_tail and not self._cancelled:
                    tail = await _await_if_needed(self._handle.finish())
                    if not self._cancelled:
                        arr = _output_array(tail)
                        if arr is not None:
                            outputs.append(arr)
                return outputs
        except asyncio.CancelledError:
            self._cancelled = True
            raise
        except BaseException as exc:
            self._record_failure(exc)
            raise


class AsyncPcmFrameProcessor:
    """f32le byte adapter over an :class:`AsyncFrameProcessor`.

    Mirror of :class:`chelsea_core.stream.PcmFrameProcessor` with
    awaitable pushes; partial samples carry across chunks.
    """

    def __init__(
        self,
        handle: Any,
        *,
        on_frame: Callable[[array], Any] | None = None,
        final_frame_policy: str | None = "pad",
        allow_finish_tail: bool | None = True,
    ):
        self._processor = AsyncFrameProcessor(
            handle,
            on_frame=on_frame,
            final_frame_policy=final_frame_policy,
            allow_finish_tail=allow_finish_tail,
        )
        self._byte_carry = b""

    @property
    def options(self) -> TransformOptions:
        """Normalized adapter options."""
        return self._processor.options

    @property
    def failed(self) -> bool:
        """True once the inner processor has failed (terminal)."""
        return self._processor.failed

    @property
    def cancelled(self) -> bool:
        """True after :meth:`cancel` or driving-task cancellation."""
        return self._processor.cancelled

    @property
    def finished(self) -> bool:
        """True once :meth:`flush` has run."""
        return self._processor.finished

    @property
    def pending_bytes(self) -> int:
        """Trailing incomplete-sample bytes carried over (always < 4)."""
        return len(self._byte_carry)

    def cancel(self) -> None:
        """Stop the pipeline without closing/resetting the handle. Idempotent."""
        self._processor.cancel()

    async def push_bytes(self, data: bytes | bytearray | memoryview) -> list[bytes]:
        """Decode whole f32le samples from ``data`` (+ carry) and process.

        Non-finite decoded samples raise INVALID_ARGUMENT before any
        engine call. Returns f32le-encoded engine outputs, in order.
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
        return [encode_f32le(o) for o in await self._processor.push(samples)]

    async def flush(self) -> list[bytes]:
        """Resolve a trailing partial sample per policy, then flush.

        Policy ``"error"`` with 1-3 trailing bytes raises before the
        finish tail runs. Returns f32le-encoded outputs.
        """
        outputs: list[bytes] = []
        if self._byte_carry:
            if self.options.final_frame_policy == "error":
                raise _invalid(
                    "Truncated f32le sample at end of PCM stream "
                    f"({len(self._byte_carry)} trailing byte(s), "
                    'finalFramePolicy "error")'
                )
            if self.options.final_frame_policy == "pad":
                padded = self._byte_carry.ljust(4, b"\x00")
                self._byte_carry = b""
                samples = decode_f32le(padded)
                _assert_finite(samples, "PCM stream samples")
                outputs.extend(
                    encode_f32le(o) for o in await self._processor.push(samples)
                )
            else:  # truncate
                self._byte_carry = b""
        outputs.extend(encode_f32le(o) for o in await self._processor.flush())
        return outputs


def astream_samples(
    handle: Any,
    chunks: AsyncIterable[Any],
    *,
    on_frame: Callable[[array], Any] | None = None,
    final_frame_policy: str | None = "pad",
    allow_finish_tail: bool | None = True,
) -> AsyncIterable[array]:
    """Async generator streaming float chunks through a handle, lazily.

    Validates handle/options eagerly at call time. The input async
    iterator is advanced only as the consumer pulls (bounded
    memory). Closing the generator (``aclose()``) or cancelling the
    driving task cancels the processor without closing/resetting
    the handle and emits no finish tail. Yields ``array('f')``
    engine outputs in order.

    Example
    -------
    >>> async for out in astream_samples(eng, chunk_stream):  # doctest: +SKIP
    ...     await sink.put(out)
    """
    processor = AsyncFrameProcessor(
        handle,
        on_frame=on_frame,
        final_frame_policy=final_frame_policy,
        allow_finish_tail=allow_finish_tail,
    )

    async def _generate():
        try:
            async for chunk in chunks:
                for out in await processor.push(chunk):
                    yield out
            for out in await processor.flush():
                yield out
        except BaseException:
            processor.cancel()
            raise

    return _generate()


def astream_pcm(
    handle: Any,
    chunks: AsyncIterable[bytes | bytearray | memoryview],
    *,
    on_frame: Callable[[array], Any] | None = None,
    final_frame_policy: str | None = "pad",
    allow_finish_tail: bool | None = True,
) -> AsyncIterable[bytes]:
    """Async generator streaming f32le byte chunks through a handle.

    Byte chunks may split samples at any boundary. Yields f32le
    ``bytes`` chunks (1:1 with engine outputs). Cancellation and
    lifecycle match :func:`astream_samples`.
    """
    processor = AsyncPcmFrameProcessor(
        handle,
        on_frame=on_frame,
        final_frame_policy=final_frame_policy,
        allow_finish_tail=allow_finish_tail,
    )

    async def _generate():
        try:
            async for chunk in chunks:
                for out in await processor.push_bytes(chunk):
                    yield out
            for out in await processor.flush():
                yield out
        except BaseException:
            processor.cancel()
            raise

    return _generate()


async def convert_wav_async(
    handle: Any,
    data: bytes | bytearray | memoryview,
    *,
    output_format: str | None = "pcm16",
    drop_finish_tail: bool | None = False,
    pipeline_depth: int | None = 16,
) -> ConvertWavResult:
    """Async offline WAV conversion (see :func:`chelsea_core.wav.convert_wav`).

    Same contract, timings shape, and parity guarantees as the
    synchronous ``convert_wav``, driven on an async (or duck-typed
    awaitable) handle through :class:`AsyncFrameProcessor` with the
    ``"pad"`` policy. ``pipeline_depth`` is validated but has no
    effect: per-handle serialization means issue-ahead cannot
    overlap native calls on one handle. Cancelling the awaiting
    task propagates ``CancelledError``, cancels the processor
    (in-flight native output dropped), and leaves the handle
    unspecified -- ``reset()`` before reuse. The handle is
    ``reset()`` first and left finished, as in the sync version.
    """
    t_all = time.perf_counter()
    _assert_async_handle(handle, "convert_wav_async")
    t_io = time.perf_counter()
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise _invalid(
            f"convert_wav_async input must be WAV bytes (got {_type_name(data)})"
        )
    raw = bytes(data)
    io_ms = (time.perf_counter() - t_io) * 1000.0

    t_decode = time.perf_counter()
    decoded: DecodedWav = decode_wav(raw)
    decode_ms = (time.perf_counter() - t_decode) * 1000.0
    samples = decoded.samples

    t_init = time.perf_counter()
    out_format, drop_tail, _depth = _normalize_convert_options(
        output_format, drop_finish_tail, pipeline_depth
    )
    await _await_if_needed(handle.reset())
    init_ms = (time.perf_counter() - t_init) * 1000.0

    t_convert = time.perf_counter()
    processor = AsyncFrameProcessor(
        handle, final_frame_policy="pad", allow_finish_tail=not drop_tail
    )
    try:
        parts: list[array] = []
        parts.extend(await processor.push(samples))
        parts.extend(await processor.flush())
    except BaseException:
        processor.cancel()
        raise
    convert_ms = (time.perf_counter() - t_convert) * 1000.0

    t_encode = time.perf_counter()
    wav_bytes = _encode_parts(parts, out_format)
    encode_ms = (time.perf_counter() - t_encode) * 1000.0

    output_samples = sum(len(p) for p in parts)
    output_seconds = output_samples / SAMPLE_RATE
    frame_count = -(-len(samples) // FRAME_SAMPLES)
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
