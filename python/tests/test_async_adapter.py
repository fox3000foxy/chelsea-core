"""Asyncio adapter tests (phase 6, model-free).

Node-parity coverage for the async handle wrapper, async frame
processor (serialization, backpressure-via-await, cancellation,
error propagation), async generators, and async WAV conversion --
against fake sync/async handles with explicit gates. Every gated
wait is wrapped in ``asyncio.wait_for`` so a regression fails
instead of hanging.
"""

from __future__ import annotations

import asyncio
import math
import struct
import threading
import unittest
from array import array

from chelsea_core import (
    FRAME_SAMPLES,
    AsyncChelseaHandle,
    AsyncFrameProcessor,
    AsyncPcmFrameProcessor,
    ChelseaError,
    astream_pcm,
    astream_samples,
    convert_wav_async,
    decode_f32le,
    encode_f32le,
    encode_wav,
)

TIMEOUT = 10.0


def assert_exact_equal(actual, expected, label: str = "exact") -> None:
    """Exact float equality; fails on first mismatch only (bounded)."""
    if len(actual) != len(expected):
        raise AssertionError(
            f"{label}: length mismatch (actual {len(actual)}, expected {len(expected)})"
        )
    for i in range(len(actual)):
        a, e = float(actual[i]), float(expected[i])
        if struct.pack("<f", a) != struct.pack("<f", e):
            raise AssertionError(
                f"{label}: first mismatch at index {i} "
                f"(actual {a!r}, expected {e!r}; lengths {len(actual)})"
            )


def concat(parts) -> array:
    out = array("f")
    for p in parts:
        out.extend(p)
    return out


class FakeSyncHandle:
    """Thread-aware echo handle recording peak concurrency."""

    def __init__(self, delay: float = 0.0):
        self.calls = {"process": 0, "finish": 0, "reset": 0, "close": 0}
        self.delay = delay
        self._active = 0
        self.max_active = 0
        self._lock = threading.Lock()

    def process(self, frame):
        with self._lock:
            self._active += 1
            self.max_active = max(self.max_active, self._active)
            self.calls["process"] += 1
        try:
            if self.delay:
                threading.Event().wait(self.delay)
            return array("f", [v * 2 for v in frame])
        finally:
            with self._lock:
                self._active -= 1

    def finish(self):
        self.calls["finish"] += 1
        return array("f", [7.0, 8.0, 9.0])

    def reset(self):
        self.calls["reset"] += 1

    def close(self):
        self.calls["close"] += 1


class FakeAsyncHandle:
    """Async echo handle with an optional asyncio gate on process()."""

    def __init__(self):
        self.calls = {"process": 0, "finish": 0, "reset": 0}
        self.gate: asyncio.Event | None = None
        self.entered: asyncio.Event | None = None
        self.frames: list[array] = []

    async def process(self, frame):
        self.calls["process"] += 1
        self.frames.append(array("f", frame))
        if self.entered is not None:
            self.entered.set()
        if self.gate is not None:
            await self.gate.wait()
        return array("f", [v * 2 for v in frame])

    async def finish(self):
        self.calls["finish"] += 1
        return array("f", [7.0, 8.0, 9.0])

    async def reset(self):
        self.calls["reset"] += 1


class TestAsyncChelseaHandle(unittest.IsolatedAsyncioTestCase):
    async def test_wrapper_serializes_and_offloads(self):
        fake = FakeSyncHandle(delay=0.01)
        eng = AsyncChelseaHandle(fake)
        frames = [array("f", [float(i)]) * FRAME_SAMPLES for i in range(6)]
        results = await asyncio.wait_for(
            asyncio.gather(*(eng.process(f) for f in frames)), TIMEOUT
        )
        self.assertEqual(fake.max_active, 1)  # serialized per handle
        for i, y in enumerate(results):
            self.assertEqual(y[0], i * 2.0)
        await eng.reset()
        tail = await eng.finish()
        self.assertEqual(len(tail), 3)
        await eng.close()
        await eng.close()  # idempotent
        self.assertTrue(eng.closed)
        self.assertEqual(fake.calls["close"], 1)
        with self.assertRaises(ChelseaError) as ctx:
            await eng.process(frames[0])
        self.assertEqual(ctx.exception.code, -2)

    async def test_close_drains_inflight_and_rejects_queued(self):
        entered = threading.Event()
        release = threading.Event()

        class GatedSync(FakeSyncHandle):
            def process(self, frame):
                entered.set()
                release.wait(TIMEOUT)
                return super().process(frame)

        fake = GatedSync()
        eng = AsyncChelseaHandle(fake)
        frame = array("f", [0.5]) * FRAME_SAMPLES
        t1 = asyncio.create_task(eng.process(frame))
        await asyncio.wait_for(asyncio.to_thread(entered.wait, TIMEOUT), TIMEOUT)
        t2 = asyncio.create_task(eng.process(frame))  # queued behind t1
        await asyncio.sleep(0.05)
        close_task = asyncio.create_task(eng.close())
        await asyncio.sleep(0.05)
        self.assertFalse(close_task.done())  # waits for in-flight t1
        release.set()
        y1 = await asyncio.wait_for(t1, TIMEOUT)  # in-flight completes
        self.assertEqual(len(y1), FRAME_SAMPLES)
        with self.assertRaises(ChelseaError) as ctx:
            await asyncio.wait_for(t2, TIMEOUT)  # queued re-checks closed
        self.assertEqual(ctx.exception.code, -2)
        await asyncio.wait_for(close_task, TIMEOUT)
        self.assertEqual(fake.calls["close"], 1)

    async def test_context_manager(self):
        fake = FakeSyncHandle()
        async with AsyncChelseaHandle(fake) as eng:
            y = await eng.process(array("f", [0.0]) * FRAME_SAMPLES)
            self.assertEqual(len(y), FRAME_SAMPLES)
        self.assertEqual(fake.calls["close"], 1)


class TestAsyncFrameProcessor(unittest.IsolatedAsyncioTestCase):
    async def test_arbitrary_chunks_and_policies(self):
        h = FakeAsyncHandle()
        proc = AsyncFrameProcessor(h)
        inp = array("f", [(i % 7) * 0.01 for i in range(5000)])
        outputs: list[array] = []
        off = 0
        for size in [1, 479, 0, 481, 960, 2000, 1079]:
            outputs.extend(await proc.push(inp[off : off + size]))
            off += size
            self.assertLess(proc.pending_samples, FRAME_SAMPLES)
        outputs.extend(await proc.flush())
        self.assertEqual(h.calls["process"], 6)
        self.assertEqual(h.calls["finish"], 1)
        out = concat(outputs)
        self.assertEqual(len(out), 6 * FRAME_SAMPLES + 3)
        assert_exact_equal(out[:4800], array("f", [v * 2 for v in inp[:4800]]), "head")
        assert_exact_equal(out[-3:], array("f", [7.0, 8.0, 9.0]), "tail")

    async def test_push_waits_for_engine_backpressure_semantics(self):
        h = FakeAsyncHandle()
        h.gate = asyncio.Event()
        proc = AsyncFrameProcessor(h)
        task = asyncio.create_task(proc.push(array("f", [0.5]) * FRAME_SAMPLES))
        await asyncio.sleep(0.1)
        self.assertFalse(task.done())  # not resolved by enqueue alone
        self.assertEqual(h.calls["process"], 1)
        h.gate.set()
        out = await asyncio.wait_for(task, TIMEOUT)
        self.assertEqual(len(out), 1)

    async def test_concurrent_pushes_serialize_in_issue_order(self):
        h = FakeAsyncHandle()

        async def slow_process(frame):
            h.calls["process"] += 1
            await asyncio.sleep(0.01)
            return array("f", [v * 2 for v in frame])

        h.process = slow_process  # type: ignore[method-assign]
        proc = AsyncFrameProcessor(h)
        t1 = asyncio.create_task(proc.push(array("f", [1.0]) * FRAME_SAMPLES))
        await asyncio.sleep(0)  # let t1 take the lock first
        t2 = asyncio.create_task(proc.push(array("f", [2.0]) * FRAME_SAMPLES))
        r1, r2 = await asyncio.wait_for(asyncio.gather(t1, t2), TIMEOUT)
        self.assertEqual(r1[0][0], 2.0)
        self.assertEqual(r2[0][0], 4.0)

    async def test_cancel_during_gated_frame_drops_output(self):
        h = FakeAsyncHandle()
        h.gate = asyncio.Event()
        h.entered = asyncio.Event()
        proc = AsyncFrameProcessor(h)
        task = asyncio.create_task(proc.push(array("f", [0.5]) * FRAME_SAMPLES))
        await asyncio.wait_for(h.entered.wait(), TIMEOUT)
        proc.cancel()
        h.gate.set()
        with self.assertRaises(ChelseaError) as ctx:
            await asyncio.wait_for(task, TIMEOUT)
        self.assertEqual(ctx.exception.code, -2)
        self.assertEqual(h.calls["process"], 1)  # in-flight ran, output dropped
        with self.assertRaises(ChelseaError):
            await proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertEqual(await proc.flush(), [])  # silent after cancel
        # Handle not closed: still usable after reset.
        await h.reset()
        self.assertEqual(len(await h.process(array("f", [0.0]) * FRAME_SAMPLES)), FRAME_SAMPLES)

    async def test_task_cancellation_marks_processor_cancelled(self):
        h = FakeAsyncHandle()
        h.gate = asyncio.Event()
        h.entered = asyncio.Event()
        proc = AsyncFrameProcessor(h)
        task = asyncio.create_task(proc.push(array("f", [0.5]) * FRAME_SAMPLES))
        await asyncio.wait_for(h.entered.wait(), TIMEOUT)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(proc.cancelled)
        h.gate.set()
        self.assertEqual(h.calls["process"], 1)

    async def test_queued_push_cancellation_marks_processor(self):
        h = FakeAsyncHandle()
        h.gate = asyncio.Event()
        h.entered = asyncio.Event()
        proc = AsyncFrameProcessor(h)
        t1 = asyncio.create_task(proc.push(array("f", [0.5]) * FRAME_SAMPLES))
        await asyncio.wait_for(h.entered.wait(), TIMEOUT)
        t2 = asyncio.create_task(proc.push(array("f", [0.5]) * FRAME_SAMPLES))
        await asyncio.sleep(0.05)  # t2 queued on the processor lock
        t2.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await t2
        self.assertTrue(proc.cancelled)
        h.gate.set()
        with self.assertRaises(ChelseaError) as ctx:
            await asyncio.wait_for(t1, TIMEOUT)  # in-flight output dropped
        self.assertEqual(ctx.exception.code, -2)

    async def test_engine_error_propagates_and_records(self):
        boom = ChelseaError(-5, "engine exploded")

        class Boom:
            async def process(self, frame):
                raise boom

            async def finish(self):
                return array("f")

            async def reset(self):
                pass

        proc = AsyncFrameProcessor(Boom())
        with self.assertRaises(ChelseaError) as ctx:
            await proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertIs(ctx.exception, boom)
        with self.assertRaises(ChelseaError) as ctx2:
            await proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertIs(ctx2.exception, boom)

    async def test_on_frame_sync_and_async_hooks(self):
        seen: list[int] = []

        async def ahook(frame):
            await asyncio.sleep(0)
            seen.append(len(frame))

        h = FakeAsyncHandle()
        proc = AsyncFrameProcessor(h, on_frame=ahook)
        await proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        await proc.flush()
        self.assertEqual(seen, [FRAME_SAMPLES])

    async def test_invalid_options_and_inputs(self):
        with self.assertRaises(ChelseaError):
            AsyncFrameProcessor(None)
        with self.assertRaises(ChelseaError):
            astream_samples(None, _empty_async())  # eager validation
        proc = AsyncFrameProcessor(FakeAsyncHandle())
        with self.assertRaises(ChelseaError) as ctx:
            await proc.push(b"bytes-not-floats")
        self.assertEqual(ctx.exception.code, -1)


async def _empty_async():
    if False:
        yield array("f")


async def _chunk_stream(chunks):
    for c in chunks:
        yield c


class TestAsyncGenerators(unittest.IsolatedAsyncioTestCase):
    async def test_astream_samples(self):
        h = FakeAsyncHandle()
        inp = array("f", [0.25]) * 2000
        chunks = [inp[:1], inp[1:961], inp[961:]]
        out = concat(
            [c async for c in astream_samples(h, _chunk_stream(chunks))]
        )
        self.assertEqual(h.calls["process"], 3)  # ceil(2000/960), pad
        self.assertEqual(len(out), 3 * FRAME_SAMPLES + 3)

    async def test_astream_aclose_cancels(self):
        h = FakeAsyncHandle()
        gen = astream_samples(
            h, _chunk_stream([array("f", [0.5]) * FRAME_SAMPLES] * 5)
        )
        first = await anext(gen)
        self.assertEqual(len(first), FRAME_SAMPLES)
        await gen.aclose()
        self.assertEqual(h.calls["process"], 1)
        self.assertEqual(h.calls["finish"], 0)
        await h.reset()
        self.assertEqual(len(await h.process(array("f", [0.0]) * FRAME_SAMPLES)), FRAME_SAMPLES)

    async def test_astream_pcm_split_and_minus_zero(self):
        h = FakeAsyncHandle()
        inp = array("f", [0.0]) * FRAME_SAMPLES
        inp[0] = -0.0
        raw = encode_f32le(inp)
        chunks = [raw[:1], raw[1:4], raw[4:4000], raw[4000:]]
        out = decode_f32le(b"".join([c async for c in astream_pcm(h, _chunk_stream(chunks))]))
        self.assertEqual(encode_f32le(out[:1]), b"\x00\x00\x00\x80")
        assert_exact_equal(out[:FRAME_SAMPLES], array("f", [v * 2 for v in inp]), "-0")

    async def test_async_pcm_processor_error_policy(self):
        h = FakeAsyncHandle()
        proc = AsyncPcmFrameProcessor(h, final_frame_policy="error")
        await proc.push_bytes(b"\x00\x00\x00")
        with self.assertRaises(ChelseaError) as ctx:
            await proc.flush()
        self.assertEqual(ctx.exception.code, -1)
        self.assertRegex(str(ctx.exception), "Truncated f32le")


class TestConvertWavAsync(unittest.IsolatedAsyncioTestCase):
    async def test_fake_handle_parity_with_sync_shape(self):
        data = encode_wav(array("f", [0.25]) * 2000)
        h = FakeAsyncHandle()
        r = await convert_wav_async(h, data)
        self.assertEqual(r.stats.frames, 3)
        self.assertEqual(r.stats.output_samples, 3 * FRAME_SAMPLES + 3)
        self.assertEqual(h.calls["reset"], 1)
        self.assertEqual(h.calls["finish"], 1)
        for name in ("io_ms", "decode_ms", "init_ms", "convert_ms", "encode_ms", "total_ms"):
            self.assertGreaterEqual(getattr(r.timings, name), 0.0, name)
        r1 = await convert_wav_async(FakeAsyncHandle(), data, pipeline_depth=1)
        self.assertEqual(r1.wav, r.wav)
        r_drop = await convert_wav_async(FakeAsyncHandle(), data, drop_finish_tail=True)
        self.assertFalse(r_drop.stats.finish_tail_kept)
        self.assertEqual(r_drop.stats.output_samples, 3 * FRAME_SAMPLES)
        with self.assertRaises(ChelseaError) as ctx:
            await convert_wav_async(FakeAsyncHandle(), data, pipeline_depth=0)
        self.assertEqual(ctx.exception.code, -1)

    async def test_convert_cancellation_propagates(self):
        h = FakeAsyncHandle()
        h.gate = asyncio.Event()
        h.entered = asyncio.Event()
        data = encode_wav(array("f", [0.5]) * FRAME_SAMPLES)
        task = asyncio.create_task(convert_wav_async(h, data))
        await asyncio.wait_for(h.entered.wait(), TIMEOUT)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        h.gate.set()


if __name__ == "__main__":
    unittest.main()
