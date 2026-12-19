"""Native parity tests against the real engine (phase 6).

Guarded by ``CHELSEA_TEST_MODELS`` (staged public .onnx directory),
mirroring the Node model-guarded blocks: synthetic embeddings only,
no bundled/private fixtures. Streaming/PCM/WAV/async outputs are
compared *exactly* (bit-for-bit, ``-0.0`` included) against the
direct 960-sample frame API on the same audio, using bounded
first-mismatch diagnostics -- never a whole-array diff.

Run::

    CHELSEA_LIB=<libchelsea.so.2> CHELSEA_TEST_MODELS=<models> \
        PYTHONPATH=python python3 -m unittest tests.test_native -v
"""

from __future__ import annotations

import asyncio
import math
import os
import struct
import unittest
from array import array

from chelsea_core import (
    FRAME_SAMPLES,
    AsyncChelseaHandle,
    ChelseaAudio,
    ChelseaError,
    astream_pcm,
    astream_samples,
    convert_wav,
    convert_wav_async,
    decode_f32le,
    decode_wav,
    encode_f32le,
    encode_wav,
    stream_pcm,
    stream_samples,
    synthetic_embedding,
)
from chelsea_core._core import _prebuild_candidate

MODELS = os.environ.get("CHELSEA_TEST_MODELS")
HAVE_MODELS = bool(MODELS and os.path.isdir(MODELS))
HAVE_LIB = bool(os.environ.get("CHELSEA_LIB") or _prebuild_candidate())
SKIP = not (HAVE_MODELS and HAVE_LIB)
SKIP_REASON = "set CHELSEA_TEST_MODELS to a staged public models dir (and CHELSEA_LIB if needed)"


def assert_exact_equal(actual, expected, label: str = "exact") -> None:
    """Bit-exact float equality; fails on first mismatch only (bounded)."""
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


def lcg_samples(frames: int, seed: int, amp: float) -> array:
    out = array("f", [0.0]) * (frames * FRAME_SAMPLES)
    s = seed
    for i in range(len(out)):
        s = (s * 1103515245 + 12345) & 0x7FFFFFFF
        out[i] = (s / 1073741824 - 1) * amp
    return out


def direct_baseline(eng: ChelseaAudio, samples: array) -> array:
    """Frame API baseline: process each 960 frame + finish() tail."""
    parts: list[array] = []
    for f in range(len(samples) // FRAME_SAMPLES):
        parts.append(
            array("f", eng.process(samples[f * FRAME_SAMPLES : (f + 1) * FRAME_SAMPLES]))
        )
    parts.append(array("f", eng.finish()))
    return concat(parts)


@unittest.skipUnless(not SKIP, SKIP_REASON)
class TestNativeStreamParity(unittest.TestCase):
    def test_stream_matches_direct_frame_api(self):
        samples = lcg_samples(30, seed=7, amp=0.1)
        with ChelseaAudio(MODELS, synthetic_embedding()) as eng:
            baseline = direct_baseline(eng, samples)
            eng.reset()
            chunks: list[array] = []
            off, sizes = 0, [100, 860, 960, 5000, 1]
            for size in sizes:
                chunks.append(samples[off : off + size])
                off += size
            chunks.append(samples[off:])
            streamed = concat(list(stream_samples(eng, chunks)))
        assert_exact_equal(streamed, baseline, "native stream vs direct")

    def test_pcm_stream_matches_direct_frame_api(self):
        samples = lcg_samples(12, seed=11, amp=0.1)
        with ChelseaAudio(MODELS, synthetic_embedding()) as eng:
            baseline = direct_baseline(eng, samples)
            eng.reset()
            raw = encode_f32le(samples)
            byte_chunks, off = [], 0
            for size in [1, 3, 7, 4000, 13]:
                byte_chunks.append(raw[off : off + size])
                off += size
            byte_chunks.append(raw[off:])
            streamed = decode_f32le(b"".join(stream_pcm(eng, byte_chunks)))
        assert_exact_equal(streamed, baseline, "native pcm stream vs direct")

    def test_processor_truncate_and_no_tail_paths(self):
        samples = lcg_samples(3, seed=5, amp=0.1)
        with ChelseaAudio(MODELS, synthetic_embedding()) as eng:
            from chelsea_core import FrameProcessor

            eng.reset()
            proc = FrameProcessor(eng, final_frame_policy="truncate", allow_finish_tail=False)
            parts = proc.push(samples[: 2 * FRAME_SAMPLES])
            parts.extend(proc.push(samples[2 * FRAME_SAMPLES : 2 * FRAME_SAMPLES + 100]))
            parts.extend(proc.flush())
            # 2 full frames processed; partial 100 dropped; no finish().
            # (Output length is engine-native; just check finite + bounded.)
            out = concat(parts)
            self.assertTrue(all(math.isfinite(v) for v in out))


@unittest.skipUnless(not SKIP, SKIP_REASON)
class TestNativeConvertParity(unittest.TestCase):
    def test_convert_wav_float32_matches_direct(self):
        samples = lcg_samples(25, seed=3, amp=0.08)
        with ChelseaAudio(MODELS, synthetic_embedding()) as eng:
            baseline = direct_baseline(eng, samples)
            res = convert_wav(
                eng, encode_wav(samples, format="float32"), output_format="float32"
            )
            self.assertEqual(res.stats.frames, 25)
            self.assertEqual(res.stats.output_samples, len(baseline))
            self.assertTrue(res.stats.finish_tail_kept)
            self.assertGreater(res.stats.rtf, 0.0)
            decoded = decode_wav(res.wav)
            assert_exact_equal(
                decoded.samples, baseline, "native convertWav float32 vs direct"
            )
            res16 = convert_wav(eng, encode_wav(samples), output_format="pcm16")
            self.assertEqual(res16.stats.output_samples, len(baseline))
            for name in ("io_ms", "decode_ms", "init_ms", "convert_ms", "encode_ms", "total_ms"):
                self.assertIsInstance(getattr(res16.timings, name), float, name)

    def test_convert_wav_depth_parity_and_drop_tail(self):
        samples = lcg_samples(6, seed=9, amp=0.08)
        data = encode_wav(samples, format="float32")
        with ChelseaAudio(MODELS, synthetic_embedding()) as eng:
            r1 = convert_wav(eng, data, output_format="float32", pipeline_depth=1)
            r64 = convert_wav(eng, data, output_format="float32", pipeline_depth=64)
            if r1.wav != r64.wav:
                raise AssertionError(
                    f"depth parity: first mismatch in {len(r1.wav)} wav bytes"
                )
            r_drop = convert_wav(
                eng, data, output_format="float32", drop_finish_tail=True
            )
            self.assertFalse(r_drop.stats.finish_tail_kept)
            self.assertLess(r_drop.stats.output_samples, r1.stats.output_samples)


@unittest.skipUnless(not SKIP, SKIP_REASON)
class TestNativeAsyncParity(unittest.IsolatedAsyncioTestCase):
    async def test_async_stream_and_convert_match_direct(self):
        samples = lcg_samples(10, seed=13, amp=0.1)
        with ChelseaAudio(MODELS, synthetic_embedding()) as sync:
            baseline = direct_baseline(sync, samples)
        eng = await AsyncChelseaHandle.create(MODELS, synthetic_embedding())
        try:
            async def chunk_stream():
                off = 0
                for size in [100, 860, 960, 5000]:
                    yield samples[off : off + size]
                    off += size
                yield samples[off:]

            streamed = concat([c async for c in astream_samples(eng, chunk_stream())])
            assert_exact_equal(streamed, baseline, "native async stream vs direct")
            # PCM async over the same audio (reset via convert path below
            # would also work; reset explicitly here).
            await eng.reset()
            raw = encode_f32le(samples)

            async def byte_stream():
                yield raw[:3]
                yield raw[3:4003]
                yield raw[4003:]

            pcm_out = decode_f32le(b"".join([c async for c in astream_pcm(eng, byte_stream())]))
            assert_exact_equal(pcm_out, baseline, "native async pcm vs direct")
            res = await convert_wav_async(
                eng, encode_wav(samples, format="float32"), output_format="float32"
            )
            assert_exact_equal(
                decode_wav(res.wav).samples, baseline, "native async convert vs direct"
            )
        finally:
            await eng.close()

    async def test_close_mid_stream_errors_the_push(self):
        eng = await AsyncChelseaHandle.create(MODELS, synthetic_embedding())
        try:
            from chelsea_core import AsyncFrameProcessor

            proc = AsyncFrameProcessor(eng)
            await proc.push(array("f", [0.0]) * (FRAME_SAMPLES * 2))
            task = asyncio.create_task(
                proc.push(array("f", [0.0]) * (FRAME_SAMPLES * 40))
            )
            await asyncio.sleep(0.05)
            close_task = asyncio.create_task(eng.close())
            with self.assertRaises(ChelseaError) as ctx:
                await asyncio.wait_for(task, timeout=60)
            self.assertIn(ctx.exception.code, (-2, -5))
            await asyncio.wait_for(close_task, timeout=60)
        finally:
            await eng.close()  # idempotent


if __name__ == "__main__":
    unittest.main()
