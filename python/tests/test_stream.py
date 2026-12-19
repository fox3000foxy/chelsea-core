"""Synchronous streaming tests (phase 6, model-free).

Python equivalent of the frame-processor portion of
``test/stream.test.cjs``: arbitrary chunking, final-partial
policies, cancellation, error propagation, f32le PCM splitting and
``-0`` bit-exactness -- all against sync fake handles. Native
parity lives in ``test_native.py``.
"""

from __future__ import annotations

import math
import struct
import unittest
from array import array

from chelsea_core import (
    FRAME_SAMPLES,
    ChelseaError,
    FrameProcessor,
    PcmFrameProcessor,
    decode_f32le,
    encode_f32le,
    stream_pcm,
    stream_samples,
)
from chelsea_core._core import _float_array, synthetic_embedding


def format_sample(v: float) -> str:
    return "-0" if v == 0 and math.copysign(1.0, v) < 0 else repr(v)


def assert_exact_equal(actual, expected, label: str = "exact") -> None:
    """Exact float/byte equality; fails on first mismatch only (bounded)."""
    if isinstance(expected, (bytes, bytearray)):
        if len(actual) != len(expected):
            raise AssertionError(
                f"{label}: length mismatch (actual {len(actual)}, expected {len(expected)})"
            )
        for i in range(len(actual)):
            if actual[i] != expected[i]:
                raise AssertionError(
                    f"{label}: first mismatch at index {i} "
                    f"(actual {actual[i]}, expected {expected[i]}; lengths {len(actual)})"
                )
        return
    if len(actual) != len(expected):
        raise AssertionError(
            f"{label}: length mismatch (actual {len(actual)}, expected {len(expected)})"
        )
    for i in range(len(actual)):
        a, e = float(actual[i]), float(expected[i])
        if struct.pack("<f", a) != struct.pack("<f", e):
            raise AssertionError(
                f"{label}: first mismatch at index {i} "
                f"(actual {format_sample(a)}, expected {format_sample(e)}; "
                f"lengths {len(actual)})"
            )


def concat(parts) -> array:
    out = array("f")
    for p in parts:
        out.extend(p)
    return out


class FakeHandle:
    """Echo x2 per frame (length-preserving) + fixed 3-sample tail."""

    def __init__(self):
        self.calls = {"process": 0, "finish": 0, "reset": 0}
        self.frames: list[array] = []

    def process(self, frame):
        self.calls["process"] += 1
        self.frames.append(array("f", frame))
        return array("f", [v * 2 for v in frame])

    def finish(self):
        self.calls["finish"] += 1
        return array("f", [7.0, 8.0, 9.0])

    def reset(self):
        self.calls["reset"] += 1


def pattern(n: int) -> array:
    return array("f", [(i % 7) * 0.01 for i in range(n)])


class TestFrameProcessor(unittest.TestCase):
    def test_arbitrary_chunks_pad_policy(self):
        h = FakeHandle()
        proc = FrameProcessor(h)
        inp = pattern(5000)
        outputs: list[array] = []
        sizes = [1, 479, 0, 481, 960, 2000, 1079]
        off = 0
        for size in sizes:
            outputs.extend(proc.push(inp[off : off + size]))
            off += size
            self.assertLess(proc.pending_samples, FRAME_SAMPLES)
        self.assertEqual(off, len(inp))
        outputs.extend(proc.flush())
        self.assertEqual(h.calls["process"], 6)  # 5 full + 1 padded
        self.assertEqual(h.calls["finish"], 1)
        out = concat(outputs)
        self.assertEqual(len(out), 6 * FRAME_SAMPLES + 3)
        assert_exact_equal(out[:4800], array("f", [v * 2 for v in inp[:4800]]), "head")
        assert_exact_equal(out[4800:5000], array("f", [v * 2 for v in inp[4800:]]), "padded-in")
        for v in out[5000:5760]:
            self.assertEqual(v, 0.0)
        assert_exact_equal(out[5760:], array("f", [7.0, 8.0, 9.0]), "tail")

    def test_truncate_policy_drops_partial_but_keeps_tail(self):
        h = FakeHandle()
        proc = FrameProcessor(h, final_frame_policy="truncate")
        parts = proc.push(array("f", [0.5]) * 1000)
        parts.extend(proc.flush())
        out = concat(parts)
        self.assertEqual(h.calls["process"], 1)
        self.assertEqual(h.calls["finish"], 1)
        self.assertEqual(len(out), FRAME_SAMPLES + 3)

    def test_error_policy_raises_on_flush_without_finish(self):
        h = FakeHandle()
        proc = FrameProcessor(h, final_frame_policy="error")
        proc.push(array("f", [0.0]) * 100)
        with self.assertRaises(ChelseaError) as ctx:
            proc.flush()
        self.assertEqual(ctx.exception.code, -1)
        self.assertRegex(str(ctx.exception), "Final partial frame")
        self.assertEqual(h.calls["process"], 0)
        self.assertEqual(h.calls["finish"], 0)
        self.assertEqual(proc.flush(), [])  # second flush is a no-op

    def test_allow_finish_tail_false_skips_finish(self):
        h = FakeHandle()
        proc = FrameProcessor(h, allow_finish_tail=False)
        parts = proc.push(array("f", [1.0]) * FRAME_SAMPLES)
        parts.extend(proc.flush())
        out = concat(parts)
        self.assertEqual(h.calls["finish"], 0)
        self.assertEqual(len(out), FRAME_SAMPLES)

    def test_empty_input_flush(self):
        h = FakeHandle()
        out = concat(FrameProcessor(h).flush())
        self.assertEqual(h.calls["process"], 0)
        self.assertEqual(h.calls["finish"], 1)
        self.assertEqual(len(out), 3)
        h2 = FakeHandle()
        out2 = concat(FrameProcessor(h2, allow_finish_tail=False).flush())
        self.assertEqual(len(out2), 0)
        self.assertEqual(h2.calls["finish"], 0)

    def test_push_after_finish_and_flush_idempotent(self):
        h = FakeHandle()
        proc = FrameProcessor(h)
        proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        proc.flush()
        self.assertEqual(proc.flush(), [])
        with self.assertRaises(ChelseaError) as ctx:
            proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertEqual(ctx.exception.code, -2)

    def test_cancel_stops_pipeline_without_closing_handle(self):
        h = FakeHandle()
        proc = FrameProcessor(h)
        proc.push(array("f", [0.25]) * FRAME_SAMPLES * 2)
        self.assertEqual(h.calls["process"], 2)
        proc.cancel()
        proc.cancel()  # idempotent
        with self.assertRaises(ChelseaError) as ctx:
            proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertEqual(ctx.exception.code, -2)
        self.assertEqual(proc.flush(), [])
        self.assertEqual(h.calls["process"], 2)
        # Handle left unclosed and usable after reset (documented contract).
        h.reset()
        y = h.process(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertEqual(len(y), FRAME_SAMPLES)

    def test_cancel_during_on_frame_drops_frame(self):
        h = FakeHandle()
        holder: dict = {}

        def hook(frame):
            holder["proc"].cancel()

        proc = FrameProcessor(h, on_frame=hook)
        holder["proc"] = proc
        with self.assertRaises(ChelseaError) as ctx:
            proc.push(array("f", [0.5]) * FRAME_SAMPLES)
        self.assertEqual(ctx.exception.code, -2)
        self.assertEqual(h.calls["process"], 0)  # cancelled before engine

    def test_on_frame_hook_sees_each_frame_and_errors_propagate(self):
        seen: list[int] = []
        h = FakeHandle()
        proc = FrameProcessor(h, on_frame=lambda f: seen.append(len(f)))
        proc.push(array("f", [0.0]) * (FRAME_SAMPLES * 2 + 10))
        proc.flush()
        self.assertEqual(seen, [FRAME_SAMPLES] * 3)  # incl. padded final

        def bad_hook(frame):
            raise ValueError("hook boom")

        h2 = FakeHandle()
        proc2 = FrameProcessor(h2, on_frame=bad_hook)
        with self.assertRaises(ValueError):
            proc2.push(array("f", [0.0]) * FRAME_SAMPLES)
        with self.assertRaises(ValueError):  # failure recorded, re-raised
            proc2.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertEqual(h2.calls["process"], 0)

    def test_async_hook_rejected_in_sync_processor(self):
        async def ahook(frame):
            return None

        proc = FrameProcessor(FakeHandle(), on_frame=ahook)
        with self.assertRaises(ChelseaError) as ctx:
            proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertEqual(ctx.exception.code, -1)

    def test_engine_error_propagates_and_is_recorded(self):
        boom = ChelseaError(-5, "engine exploded")

        class Boom:
            def process(self, frame):
                raise boom

            def finish(self):
                return []

            def reset(self):
                pass

        proc = FrameProcessor(Boom())
        with self.assertRaises(ChelseaError) as ctx:
            proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertIs(ctx.exception, boom)
        with self.assertRaises(ChelseaError) as ctx2:
            proc.push(array("f", [0.0]) * FRAME_SAMPLES)
        self.assertIs(ctx2.exception, boom)
        with self.assertRaises(ChelseaError):
            proc.flush()

    def test_invalid_inputs_and_options(self):
        h = FakeHandle()
        proc = FrameProcessor(h)
        for bad_chunk in ("nope", b"\x00\x00", 123, None):
            with self.assertRaises(ChelseaError) as ctx:
                proc2 = FrameProcessor(FakeHandle())
                proc2.push(bad_chunk)
            self.assertEqual(ctx.exception.code, -1, bad_chunk)
        bad = array("f", [0.0]) * FRAME_SAMPLES
        bad[5] = float("nan")
        with self.assertRaises(ChelseaError) as ctx:
            FrameProcessor(FakeHandle()).push(bad)
        self.assertEqual(ctx.exception.code, -1)
        self.assertRegex(str(ctx.exception), "finite")
        with self.assertRaises(ChelseaError):
            FrameProcessor(None)  # type: ignore[arg-type]
        with self.assertRaises(ChelseaError):
            FrameProcessor(h, final_frame_policy="bogus")
        with self.assertRaises(ChelseaError):
            FrameProcessor(h, on_frame="not-callable")  # type: ignore[arg-type]
        # Generators validate handles/options eagerly at call time.
        with self.assertRaises(ChelseaError):
            stream_samples(None, [])  # type: ignore[arg-type]
        with self.assertRaises(ChelseaError):
            stream_samples(h, [], final_frame_policy="bogus")

    def test_sequence_inputs_accepted(self):
        h = FakeHandle()
        proc = FrameProcessor(h)
        out = proc.push([0.5] * FRAME_SAMPLES)
        self.assertEqual(len(out[0]), FRAME_SAMPLES)
        proc2 = FrameProcessor(FakeHandle())
        out2 = proc2.push((0.5,) * FRAME_SAMPLES)
        self.assertEqual(len(out2[0]), FRAME_SAMPLES)


class TestGenerators(unittest.TestCase):
    def test_stream_samples_is_lazy_and_pull_bounded(self):
        h = FakeHandle()
        pulled: list[int] = []

        def source():
            for i in range(4):
                pulled.append(i)
                yield array("f", [0.5]) * 480

        gen = stream_samples(h, source())
        self.assertEqual(pulled, [])
        self.assertEqual(h.calls["process"], 0)
        first = next(gen)
        self.assertEqual(len(first), FRAME_SAMPLES)
        self.assertEqual(pulled, [0, 1])  # two 480-chunks made one frame
        self.assertEqual(h.calls["process"], 1)
        rest = list(gen)
        # 4 chunks = 1920 samples = 2 frames exactly, plus finish tail.
        self.assertEqual(h.calls["process"], 2)
        self.assertEqual(h.calls["finish"], 1)
        self.assertEqual(len(concat(rest)) + len(first), 2 * FRAME_SAMPLES + 3)

    def test_generator_close_cancels_without_more_engine_calls(self):
        h = FakeHandle()
        gen = stream_samples(h, [array("f", [0.5]) * FRAME_SAMPLES] * 10)
        next(gen)
        self.assertEqual(h.calls["process"], 1)
        gen.close()
        with self.assertRaises(StopIteration):
            next(gen)
        self.assertEqual(h.calls["process"], 1)
        self.assertEqual(h.calls["finish"], 0)
        h.reset()
        self.assertEqual(len(h.process(array("f", [0.0]) * FRAME_SAMPLES)), FRAME_SAMPLES)

    def test_input_iterator_error_propagates(self):
        h = FakeHandle()

        def source():
            yield array("f", [0.5]) * FRAME_SAMPLES
            raise RuntimeError("source boom")

        gen = stream_samples(h, source())
        next(gen)
        with self.assertRaises(RuntimeError):
            next(gen)


class TestPcmProcessor(unittest.TestCase):
    def test_split_inside_samples_reassembles(self):
        h = FakeHandle()
        proc = PcmFrameProcessor(h)
        inp = array("f", [math.sin(i / 10) * 0.3 for i in range(2345)])
        raw = encode_f32le(inp)
        outputs: list[bytes] = []
        off = 0
        for size in [1, 3, 5, 7, 4000]:
            outputs.extend(proc.push_bytes(raw[off : off + size]))
            off += size
            self.assertLess(proc.pending_bytes, 4)
        outputs.extend(proc.push_bytes(raw[off:]))
        outputs.extend(proc.flush())
        self.assertEqual(h.calls["process"], 3)  # 2 full + 1 padded
        out = decode_f32le(b"".join(outputs))
        self.assertEqual(len(out), 3 * FRAME_SAMPLES + 3)
        assert_exact_equal(
            out[: len(inp)], array("f", [v * 2 for v in inp]), "pcm reassembled"
        )
        assert_exact_equal(out[-3:], array("f", [7.0, 8.0, 9.0]), "pcm tail")

    def test_minus_zero_survives_f32le_bit_exactly(self):
        h = FakeHandle()
        inp = array("f", [0.0]) * FRAME_SAMPLES
        inp[0] = -0.0
        inp[1] = 0.0
        inp[2] = -0.5
        out = decode_f32le(b"".join(stream_pcm(h, [encode_f32le(inp)])))
        self.assertEqual(encode_f32le(out[:1]), b"\x00\x00\x00\x80")
        self.assertEqual(encode_f32le(out[1:2]), b"\x00\x00\x00\x00")
        assert_exact_equal(
            out[:FRAME_SAMPLES], array("f", [v * 2 for v in inp]), "-0 frame"
        )

    def test_truncated_final_sample_policies(self):
        # error: 3 trailing bytes at flush error before any finish.
        h = FakeHandle()
        proc = PcmFrameProcessor(h, final_frame_policy="error")
        proc.push_bytes(b"\x00\x00\x00")
        with self.assertRaises(ChelseaError) as ctx:
            proc.flush()
        self.assertEqual(ctx.exception.code, -1)
        self.assertRegex(str(ctx.exception), "Truncated f32le")
        self.assertEqual(h.calls["finish"], 0)

        # truncate: trailing bytes dropped, frame still flushes (+tail).
        h2 = FakeHandle()
        proc2 = PcmFrameProcessor(h2, final_frame_policy="truncate", allow_finish_tail=False)
        parts2 = proc2.push_bytes(encode_f32le(array("f", [0.5]) * FRAME_SAMPLES))
        proc2.push_bytes(b"\x01\x02")
        parts2.extend(proc2.flush())
        out = b"".join(parts2)
        self.assertEqual(h2.calls["process"], 1)
        self.assertEqual(len(out), FRAME_SAMPLES * 4)

        # pad: one 0x00 byte zero-fills to a 0.0 sample in a padded frame.
        h3 = FakeHandle()
        proc3 = PcmFrameProcessor(h3, final_frame_policy="pad", allow_finish_tail=False)
        parts3 = proc3.push_bytes(encode_f32le(array("f", [0.5]) * FRAME_SAMPLES))
        proc3.push_bytes(b"\x00")
        parts3.extend(proc3.flush())
        out3 = b"".join(parts3)
        self.assertEqual(h3.calls["process"], 2)
        self.assertEqual(decode_f32le(out3)[FRAME_SAMPLES], 0.0)

    def test_nonfinite_decoded_samples_error_without_engine_calls(self):
        h = FakeHandle()
        proc = PcmFrameProcessor(h)
        bad = bytearray(FRAME_SAMPLES * 4)
        struct.pack_into("<f", bad, 40, float("nan"))
        with self.assertRaises(ChelseaError) as ctx:
            proc.push_bytes(bytes(bad))
        self.assertEqual(ctx.exception.code, -1)
        self.assertEqual(h.calls["process"], 0)

    def test_push_bytes_type_validation(self):
        proc = PcmFrameProcessor(FakeHandle())
        with self.assertRaises(ChelseaError) as ctx:
            proc.push_bytes("nope")  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.code, -1)


class TestCoreHelpers(unittest.TestCase):
    def test_error_formatting(self):
        e = ChelseaError(-1, "bad thing")
        self.assertEqual(e.code, -1)
        self.assertEqual(e.error_name, "invalid argument")
        self.assertEqual(str(e), "Chelsea invalid argument (-1): bad thing")

    def test_synthetic_embedding(self):
        emb = synthetic_embedding()
        self.assertEqual(len(emb), 256)
        self.assertEqual(emb[0], 1.0)
        self.assertEqual(emb[1], 0.0)

    def test_float_array_rejects_nonfinite_with_index(self):
        with self.assertRaises(ChelseaError) as ctx:
            _float_array([0.0, float("inf")], 2, "Audio frame")
        self.assertEqual(ctx.exception.code, -1)
        self.assertRegex(str(ctx.exception), "index 1")


if __name__ == "__main__":
    unittest.main()
