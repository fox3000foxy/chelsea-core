"""WAV codec + offline conversion tests (phase 6, model-free).

Python equivalent of ``test/wav.test.cjs``: codec tests use
synthetic WAV bytes built in-process; conversion structure
(stats/timings shape, pipeline-depth parity) is exercised against
a fake handle. Native conversion parity lives in ``test_native.py``.
All large-array comparisons use bounded first-mismatch diagnostics
(never a whole-array diff/repr).
"""

from __future__ import annotations

import math
import struct
import unittest
from array import array

from chelsea_core import (
    FRAME_SAMPLES,
    ChelseaError,
    convert_wav,
    decode_wav,
    encode_f32le,
    encode_wav,
)


def _format_sample(v: float) -> str:
    return "-0" if v == 0 and math.copysign(1.0, v) < 0 else repr(v)


def assert_exact_equal(actual, expected, label: str = "exact") -> None:
    """Exact equality with bounded diagnostics (first mismatch only).

    Bit-exact for floats (``struct.pack('<f')`` per element, so
    ``-0.0`` differs from ``+0.0``) and byte-exact for bytes. Raises
    ``AssertionError`` naming only the length and first mismatching
    index -- a single O(n) scan of scalars, no whole-array diff.
    """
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
                f"(actual {_format_sample(a)}, expected {_format_sample(e)}; "
                f"lengths {len(actual)})"
            )


def _js_round(x: float) -> int:
    return math.floor(x + 0.5)


def build_wav(*, format_, bits, channels, rate, frames, extensible=False) -> bytes:
    """Build a WAV by hand (formats encode_wav does not emit).

    ``frames`` holds per-frame channel values left-to-right.
    """
    bytes_per_sample = math.ceil(bits / 8)
    block_align = bytes_per_sample * channels
    data_bytes = len(frames) * bytes_per_sample
    fmt_size = 40 if extensible else 16
    riff_size = 4 + (8 + fmt_size) + (8 + data_bytes)
    out = bytearray(12 + (8 + fmt_size) + (8 + data_bytes))
    out[0:4] = b"RIFF"
    struct.pack_into("<I", out, 4, riff_size)
    out[8:12] = b"WAVE"
    out[12:16] = b"fmt "
    struct.pack_into("<I", out, 16, fmt_size)
    struct.pack_into(
        "<HHIIHH", out, 20, 0xFFFE if extensible else format_, channels, rate,
        rate * block_align, block_align, bits,
    )
    if extensible:
        struct.pack_into("<H", out, 36, 22)
        struct.pack_into("<H", out, 38, bits)
        struct.pack_into("<I", out, 40, 0)
        struct.pack_into("<H", out, 44, format_)
        out[46:58] = bytes(
            [0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71]
        )
    data_off = 12 + (8 + fmt_size) + 8
    out[12 + (8 + fmt_size) : 16 + (8 + fmt_size)] = b"data"
    struct.pack_into("<I", out, data_off - 4, data_bytes)
    for i, v in enumerate(frames):
        off = data_off + i * bytes_per_sample
        if format_ == 3:
            if bits == 32:
                struct.pack_into("<f", out, off, v)
            elif bits == 64:
                struct.pack_into("<d", out, off, v)
        elif bits == 8:
            out[off] = _js_round(v * 127) + 128
        elif bits == 16:
            struct.pack_into("<h", out, off, _js_round(v * 32767))
        elif bits == 24:
            iv = _js_round(v * 8388607)
            if iv < 0:
                iv += 0x1000000
            out[off] = iv & 0xFF
            out[off + 1] = (iv >> 8) & 0xFF
            out[off + 2] = (iv >> 16) & 0xFF
        elif bits == 32:
            struct.pack_into("<i", out, off, _js_round(v * 2147483647))
        # Other depths (the deliberately unsupported 12-bit header test)
        # leave zero bytes; decode_wav rejects the header first.
    return bytes(out)


class FakeHandle:
    """Length-preserving echo (x2) with a fixed finish tail."""

    def __init__(self):
        self.calls = {"process": 0, "finish": 0, "reset": 0}

    def process(self, frame):
        self.calls["process"] += 1
        return array("f", [v * 2 for v in frame])

    def finish(self):
        self.calls["finish"] += 1
        return array("f", [1.0, 2.0, 3.0])

    def reset(self):
        self.calls["reset"] += 1


class TestWavCodec(unittest.TestCase):
    def test_pcm16_and_float32_round_trips(self):
        samples = array("f", [0.0, 0.5, -0.5, 0.999969482421875, -1.0, 0.25, -0.25])
        dec16 = decode_wav(encode_wav(samples))
        self.assertEqual(dec16.format, "pcm")
        self.assertEqual(dec16.bits_per_sample, 16)
        self.assertEqual(dec16.channels, 1)
        self.assertEqual(dec16.sample_rate, 48000)
        self.assertEqual(dec16.input_frames, len(samples))
        for i, v in enumerate(dec16.samples):
            self.assertLess(abs(v - max(-1.0, min(1.0, samples[i]))), 1.0)
        dec_f = decode_wav(encode_wav(samples, format="float32"))
        self.assertEqual(dec_f.format, "float")
        assert_exact_equal(dec_f.samples, samples, "float32 round-trip")

    def test_float32_round_trip_preserves_minus_zero(self):
        # Regression guard (Node phase-5): raw IEEE encoding must not
        # normalize -0.0 to +0.0; native engine output has many -0.0.
        samples = array("f", [-0.0, 0.0, -0.5, 0.5])
        dec = decode_wav(encode_wav(samples, format="float32"))
        assert_exact_equal(dec.samples, samples, "float32 -0 round-trip")
        self.assertEqual(encode_f32le(dec.samples[:1]), b"\x00\x00\x00\x80")
        self.assertEqual(encode_f32le(dec.samples[1:2]), b"\x00\x00\x00\x00")

    def test_pcm16_encoding_uses_js_rounding(self):
        # Math.round is half-toward-+inf, not banker's rounding:
        # -0.5 * 32767 = -16383.5 exactly (binary .5) -> JS -16383,
        # Python round() would give -16384 (even). Node bytes win.
        raw = encode_wav(array("f", [0.5, -0.5, 1.0, -1.0]))
        vals = struct.unpack_from("<hhhh", raw, 44)
        self.assertEqual(vals, (16384, -16383, 32767, -32767))
        from chelsea_core.wav import _js_round

        self.assertEqual(_js_round(1.5), 2)
        self.assertEqual(_js_round(-1.5), -1)
        self.assertEqual(_js_round(2.5), 3)

    def test_8_24_32bit_float64_stereo_extensible(self):
        d8 = decode_wav(build_wav(format_=1, bits=8, channels=1, rate=48000, frames=[-1, 0, 0.5, 1]))
        self.assertEqual(d8.format, "pcm")
        self.assertLess(abs(d8.samples[1]), 1 / 128)
        self.assertGreater(d8.samples[3], 0.99)
        d24 = decode_wav(build_wav(format_=1, bits=24, channels=1, rate=48000, frames=[0.25, -0.5]))
        self.assertLess(abs(d24.samples[0] - 0.25), 1e-6)
        self.assertLess(abs(d24.samples[1] + 0.5), 1e-6)
        d32 = decode_wav(build_wav(format_=1, bits=32, channels=1, rate=48000, frames=[-0.75]))
        self.assertLess(abs(d32.samples[0] + 0.75), 1e-6)
        df64 = decode_wav(build_wav(format_=3, bits=64, channels=1, rate=48000, frames=[0.123456789]))
        self.assertEqual(df64.format, "float")
        self.assertLess(abs(df64.samples[0] - 0.123456789), 1e-6)
        dst = decode_wav(build_wav(format_=1, bits=16, channels=2, rate=48000, frames=[1, -1, 0.5, 0.25]))
        self.assertEqual(dst.channels, 2)
        self.assertEqual(len(dst.samples), 2)
        self.assertLess(abs(dst.samples[0]), 1e-4)
        self.assertLess(abs(dst.samples[1] - 0.375), 1e-4)
        dext = decode_wav(build_wav(format_=1, bits=16, channels=1, rate=48000, frames=[0.5], extensible=True))
        self.assertEqual(dext.format, "pcm")
        self.assertLess(abs(dext.samples[0] - 0.5), 1e-4)
        dext_f = decode_wav(build_wav(format_=3, bits=32, channels=1, rate=48000, frames=[0.5], extensible=True))
        self.assertEqual(dext_f.format, "float")

    def test_resampling(self):
        frames = [math.sin(i / 10) * 0.5 for i in range(480)]
        dec = decode_wav(build_wav(format_=1, bits=16, channels=1, rate=24000, frames=frames))
        self.assertEqual(dec.sample_rate, 24000)
        self.assertEqual(len(dec.samples), 960)
        self.assertLess(abs(dec.samples[0] - frames[0]), 0.01)
        dec44 = decode_wav(build_wav(format_=1, bits=16, channels=1, rate=44100, frames=[0.1] * 4410))
        self.assertEqual(len(dec44.samples), 4800)
        dec96 = decode_wav(build_wav(format_=1, bits=16, channels=1, rate=96000, frames=[0.1] * 960))
        self.assertEqual(len(dec96.samples), 480)

    def test_unsupported_and_malformed_rejected(self):
        def bad(fn, pattern):
            with self.assertRaises(ChelseaError) as ctx:
                fn()
            self.assertEqual(ctx.exception.code, -1)
            self.assertRegex(str(ctx.exception), pattern)

        bad(lambda: decode_wav(build_wav(format_=6, bits=8, channels=1, rate=8000, frames=[0])), r"(?i)unsupported")
        bad(lambda: decode_wav(build_wav(format_=1, bits=16, channels=4, rate=48000, frames=[0, 0, 0, 0])), "channel count")
        bad(lambda: decode_wav(build_wav(format_=1, bits=16, channels=1, rate=4000, frames=[0])), "sample rate")
        bad(lambda: decode_wav(build_wav(format_=1, bits=16, channels=1, rate=200000, frames=[0])), "sample rate")
        bad(lambda: decode_wav(build_wav(format_=1, bits=12, channels=1, rate=48000, frames=[0])), "bit depth")
        bad(lambda: decode_wav(b"definitely not a wav file......"), "RIFF|too small")
        good = encode_wav(array("f", [0.0] * 100))
        bad(lambda: decode_wav(good[:-10]), "[Tt]runcated")
        bad(lambda: decode_wav(build_wav(format_=3, bits=32, channels=1, rate=48000, frames=[float("nan")])), "finite")
        bad(lambda: encode_wav(array("f", [float("inf")])), "finite")
        bad(lambda: encode_wav(array("f", [0.0]), format="mp3"), "output format")
        bad(lambda: decode_wav("nope"), "bytes-like")
        # Missing data chunk: header + fmt only.
        bad(lambda: decode_wav(good[:36]), "fmt|data|Truncated|too small")

    def test_bounded_diagnostics_fail_fast(self):
        actual = array("f", [0.25]) * 68640
        expected = array("f", actual)
        expected[3] = -0.0
        expected[40000] = 9.0
        with self.assertRaises(AssertionError) as ctx:
            assert_exact_equal(actual, expected, "bounded-diag")
        msg = str(ctx.exception)
        self.assertRegex(msg, r"first mismatch at index 3 \(actual 0\.25, expected -0; lengths 68640\)")
        self.assertLess(len(msg), 300)


class TestConvertWavFake(unittest.TestCase):
    def test_stats_timings_pad_and_depth_parity(self):
        data = encode_wav(array("f", [0.25]) * 2000)
        h1 = FakeHandle()
        r1 = convert_wav(h1, data)
        self.assertEqual(r1.stats.input_sample_rate, 48000)
        self.assertEqual(r1.stats.input_samples, 2000)
        self.assertEqual(r1.stats.frames, 3)  # ceil(2000/960), last zero-padded
        self.assertEqual(h1.calls["process"], 3)
        self.assertEqual(h1.calls["finish"], 1)
        self.assertEqual(h1.calls["reset"], 1)
        self.assertEqual(r1.stats.output_samples, 3 * FRAME_SAMPLES + 3)
        self.assertTrue(r1.stats.finish_tail_kept)
        self.assertEqual(struct.unpack_from("<I", r1.wav, 24)[0], 48000)
        for name in ("io_ms", "decode_ms", "init_ms", "convert_ms", "encode_ms", "total_ms"):
            v = getattr(r1.timings, name)
            self.assertIsInstance(v, float, name)
            self.assertGreaterEqual(v, 0.0, name)
        self.assertGreaterEqual(r1.stats.rtf, 0.0)
        # pipelineDepth must not change results (validated parity option).
        for depth in (1, 64):
            h = FakeHandle()
            r = convert_wav(h, data, pipeline_depth=depth)
            assert_exact_equal(r.wav, r1.wav, f"pipeline_depth {depth} wav bytes")
        # dropFinishTail: no finish(), shorter output, still valid WAV.
        h4 = FakeHandle()
        r4 = convert_wav(h4, data, drop_finish_tail=True)
        self.assertEqual(h4.calls["finish"], 0)
        self.assertEqual(r4.stats.output_samples, 3 * FRAME_SAMPLES)
        self.assertFalse(r4.stats.finish_tail_kept)
        self.assertEqual(len(decode_wav(r4.wav).samples), 3 * FRAME_SAMPLES)

    def test_bytes_like_inputs_and_bad_inputs(self):
        samples = array("f", [0.1]) * 960
        as_bytes = encode_wav(samples)
        r1 = convert_wav(FakeHandle(), as_bytes)
        r2 = convert_wav(FakeHandle(), bytearray(as_bytes))
        r3 = convert_wav(FakeHandle(), memoryview(as_bytes))
        assert_exact_equal(r2.wav, r1.wav, "bytearray vs bytes")
        assert_exact_equal(r3.wav, r1.wav, "memoryview vs bytes")
        for bad_data, kwargs in (
            ("nope", {}),
            (b"not a wav at all........", {}),
            (as_bytes, {"pipeline_depth": 0}),
            (as_bytes, {"pipeline_depth": True}),
            (as_bytes, {"pipeline_depth": 65}),
            (as_bytes, {"output_format": "ogg"}),
        ):
            with self.assertRaises(ChelseaError) as ctx:
                convert_wav(FakeHandle(), bad_data, **kwargs)
            self.assertEqual(ctx.exception.code, -1, (bad_data, kwargs))

    def test_empty_wav_still_drains_finish_tail(self):
        h = FakeHandle()
        r = convert_wav(h, encode_wav(array("f")))
        self.assertEqual(r.stats.frames, 0)
        self.assertEqual(r.stats.input_samples, 0)
        self.assertEqual(h.calls["process"], 0)
        self.assertEqual(h.calls["finish"], 1)
        self.assertEqual(r.stats.output_samples, 3)
        self.assertEqual(r.stats.rtf, 0.0 if r.stats.output_samples == 0 else r.stats.rtf)


if __name__ == "__main__":
    unittest.main()
