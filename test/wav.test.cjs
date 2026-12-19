"use strict";

/**
 * WAV codec + offline conversion tests (phase 5).
 *
 * Codec tests are model-free (synthetic WAV bytes built in-process).
 * Conversion tests against the real engine are model-guarded; the
 * structural contract (stats/timings shape, pipeline-depth parity) is
 * also exercised against a fake handle so it runs everywhere.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {
	Chelsea,
	ChelseaSync,
	ChelseaError,
	convertWav,
	syntheticEmbedding,
	FRAME_SAMPLES,
} = require("../lib/index.cjs");
const { decodeWav, encodeWav } = require("../lib/wav.cjs");

const MODELS = process.env.CHELSEA_TEST_MODELS;
const SKIP_NATIVE =
	!(MODELS && fs.existsSync(MODELS)) &&
	"set CHELSEA_TEST_MODELS to a models directory to run native WAV tests";
const OPTS_NATIVE = { skip: SKIP_NATIVE };

/**
 * Bounded rendering of one sample value for mismatch messages.
 *
 * @param {number | undefined} v Sample value.
 * @returns {string} Bounded label (`-0` distinguished from `0`).
 */
function formatSample(v) {
	return Object.is(v, -0) ? "-0" : String(v);
}

/**
 * Exact-equality assertion for typed arrays with bounded diagnostics.
 *
 * `assert.deepEqual` must not be used on large typed arrays: when the
 * arrays differ at many positions, Node's failure path tries to build
 * a diff over every element, which explodes in time and memory
 * (observed: >150 s and ~3 GiB RSS for two differing 68640-sample
 * Float32Arrays, versus <0.3 s when only one element differs). This
 * helper keeps the same exact semantics as `deepStrictEqual` for
 * sample values — `Object.is` per element, so NaN equals NaN and
 * `-0` differs from `+0` — but on mismatch it fails fast with the
 * length and the first mismatching index only. The scan itself is a
 * single O(n) pass over scalars with no per-element allocation, so
 * both success and failure are bounded regardless of array size.
 *
 * @param {Float32Array | Uint8Array} actual Actual values.
 * @param {Float32Array | Uint8Array} expected Expected values.
 * @param {string} label Short label for failure messages.
 * @returns {void}
 */
function assertExactTypedArrayEqual(actual, expected, label) {
	assert.equal(
		actual.length,
		expected.length,
		`${label}: length mismatch (actual ${actual.length}, expected ${expected.length})`,
	);
	for (let i = 0; i < actual.length; i++) {
		if (!Object.is(actual[i], expected[i])) {
			assert.fail(
				`${label}: first mismatch at index ${i} ` +
					`(actual ${formatSample(actual[i])}, expected ${formatSample(expected[i])}; ` +
					`lengths ${actual.length})`,
			);
		}
	}
}

/**
 * Build a WAV file by hand (for formats encodeWav does not emit:
 * 8/24/32-bit PCM, float64, stereo, non-48k rates, extensible).
 *
 * @param {{ format: number, bits: number, channels: number, rate: number, frames: number[], extensible?: boolean }} spec
 *   `frames` holds per-frame channel values left-to-right (interleaved).
 * @returns {Buffer} Complete WAV bytes.
 */
function buildWav(spec) {
	const { format, bits, channels, rate, frames, extensible } = spec;
	const bytesPerSample = Math.ceil(bits / 8);
	const blockAlign = bytesPerSample * channels;
	const dataBytes = frames.length * bytesPerSample;
	const fmtSize = extensible ? 40 : 16;
	const riffSize = 4 + (8 + fmtSize) + (8 + dataBytes);
	const out = Buffer.alloc(12 + (8 + fmtSize) + (8 + dataBytes));
	/**
	 * @param {number} off Byte offset.
	 * @param {string} tag Four-char tag.
	 * @returns {void}
	 */
	const tag = (off, t) => {
		for (let i = 0; i < 4; i++) out[off + i] = t.charCodeAt(i);
	};
	tag(0, "RIFF");
	out.writeUInt32LE(riffSize, 4);
	tag(8, "WAVE");
	tag(12, "fmt ");
	out.writeUInt32LE(fmtSize, 16);
	out.writeUInt16LE(extensible ? 0xfffe : format, 20);
	out.writeUInt16LE(channels, 22);
	out.writeUInt32LE(rate, 24);
	out.writeUInt32LE(rate * blockAlign, 28);
	out.writeUInt16LE(blockAlign, 32);
	out.writeUInt16LE(bits, 34);
	if (extensible) {
		out.writeUInt16LE(22, 36); // cbSize (fmt body+16)
		out.writeUInt16LE(bits, 38); // valid bits (body+18)
		out.writeUInt32LE(0, 40); // channel mask (body+20)
		// SubFormat GUID at body+24 = file offset 44: u16 format tag + tail.
		out.writeUInt16LE(format, 44);
		const tail = [
			0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
		];
		for (let i = 0; i < tail.length; i++) out[46 + i] = tail[i];
	}
	const dataOff = 12 + (8 + fmtSize) + 8;
	tag(12 + (8 + fmtSize), "data");
	out.writeUInt32LE(dataBytes, dataOff - 4);
	for (let i = 0; i < frames.length; i++) {
		const off = dataOff + i * bytesPerSample;
		const v = frames[i];
		if (format === 3) {
			if (bits === 32) out.writeFloatLE(v, off);
			else out.writeDoubleLE(v, off);
		} else if (bits === 8) {
			out[off] = Math.round(v * 127) + 128;
		} else if (bits === 16) {
			out.writeInt16LE(Math.round(v * 32767), off);
		} else if (bits === 24) {
			let iv = Math.round(v * 8388607);
			if (iv < 0) iv += 0x1000000;
			out[off] = iv & 0xff;
			out[off + 1] = (iv >> 8) & 0xff;
			out[off + 2] = (iv >> 16) & 0xff;
		} else if (bits === 32) {
			out.writeInt32LE(Math.round(v * 2147483647), off);
		}
		// Other bit depths (e.g. the deliberately-unsupported 12-bit
		// header test) leave zero bytes; decodeWav rejects the header
		// before reading samples.
	}
	return out;
}

/**
 * Fake async handle for structural convertWav tests: length-preserving
 * echo with a constant scale, fixed finish tail.
 */
function fakeHandle() {
	const calls = { process: 0, finish: 0, reset: 0 };
	return {
		calls,
		/**
		 * @param {Float32Array} frame Incoming frame.
		 * @returns {Promise<Float32Array>} Scaled copy.
		 */
		async process(frame) {
			calls.process++;
			return Float32Array.from(frame, (v) => v * 2);
		},
		/**
		 * @returns {Promise<Float32Array>} Fixed tail.
		 */
		async finish() {
			calls.finish++;
			return new Float32Array([1, 2, 3]);
		},
		/**
		 * @returns {Promise<void>} Nothing.
		 */
		async reset() {
			calls.reset++;
		},
	};
}

test("wav codec: pcm16 and float32 round-trips are value-preserving", () => {
	const samples = new Float32Array([
		0, 0.5, -0.5, 0.999969482421875, -1, 0.25, -0.25,
	]);
	const dec16 = decodeWav(encodeWav(samples));
	assert.equal(dec16.format, "pcm");
	assert.equal(dec16.bitsPerSample, 16);
	assert.equal(dec16.channels, 1);
	assert.equal(dec16.sampleRate, 48000);
	assert.equal(dec16.inputFrames, samples.length);
	for (let i = 0; i < samples.length; i++) {
		assert.ok(
			Math.abs(dec16.samples[i] - Math.max(-1, Math.min(1, samples[i]))) < 1,
			`sample ${i} within pcm16 quantization of clamped input`,
		);
	}
	const decF = decodeWav(encodeWav(samples, { format: "float32" }));
	assert.equal(decF.format, "float");
	assertExactTypedArrayEqual(decF.samples, samples, "float32 round-trip");
});

test("wav codec: float32 round-trip preserves -0 exactly (raw IEEE, no normalization)", () => {
	// Regression: encodeWav used `samples[i] || 0`, turning -0 into
	// +0. Native engine output contains thousands of -0 samples
	// (measured 12975 in one 68640-sample conversion), so the decoded
	// WAV differed from the direct baseline at every one of them and
	// deepStrictEqual semantics (Object.is) reported a mismatch.
	const samples = new Float32Array([-0, 0, -0.5, 0.5]);
	const dec = decodeWav(encodeWav(samples, { format: "float32" }));
	assertExactTypedArrayEqual(dec.samples, samples, "float32 -0 round-trip");
	assert.ok(Object.is(dec.samples[0], -0), "index 0 stays -0");
	assert.ok(Object.is(dec.samples[1], 0), "index 1 stays +0");
});

test("bounded diagnostics: exact-match helper fails fast with first mismatch only", () => {
	// Regression guard for the deepEqual-diff explosion: with two
	// 68640-sample arrays differing at many positions, the helper must
	// throw immediately, naming only the first mismatch, instead of
	// building a whole-array diff.
	const actual = new Float32Array(68640).fill(0.25);
	const expected = Float32Array.from(actual);
	expected[3] = -0;
	expected[40000] = 9;
	assert.throws(
		() => assertExactTypedArrayEqual(actual, expected, "bounded-diag"),
		(e) =>
			e instanceof assert.AssertionError &&
			/first mismatch at index 3 \(actual 0\.25, expected -0; lengths 68640\)/.test(
				e.message,
			) &&
			e.message.length < 300,
	);
	assert.throws(
		() =>
			assertExactTypedArrayEqual(
				new Float32Array(2),
				new Float32Array(3),
				"bounded-diag",
			),
		(e) =>
			e instanceof assert.AssertionError &&
			/length mismatch \(actual 2, expected 3\)/.test(e.message),
	);
});

test("wav codec: 8/24/32-bit PCM, float64, stereo downmix, extensible decode", () => {
	// 8-bit PCM (unsigned).
	const d8 = decodeWav(
		buildWav({
			format: 1,
			bits: 8,
			channels: 1,
			rate: 48000,
			frames: [-1, 0, 0.5, 1],
		}),
	);
	assert.equal(d8.format, "pcm");
	assert.ok(Math.abs(d8.samples[1] - 0) < 1 / 128);
	assert.ok(d8.samples[3] > 0.99);
	// 24-bit PCM.
	const d24 = decodeWav(
		buildWav({
			format: 1,
			bits: 24,
			channels: 1,
			rate: 48000,
			frames: [0.25, -0.5],
		}),
	);
	assert.ok(Math.abs(d24.samples[0] - 0.25) < 1e-6);
	assert.ok(Math.abs(d24.samples[1] + 0.5) < 1e-6);
	// 32-bit PCM.
	const d32 = decodeWav(
		buildWav({
			format: 1,
			bits: 32,
			channels: 1,
			rate: 48000,
			frames: [-0.75],
		}),
	);
	assert.ok(Math.abs(d32.samples[0] + 0.75) < 1e-6);
	// Float64.
	const df64 = decodeWav(
		buildWav({
			format: 3,
			bits: 64,
			channels: 1,
			rate: 48000,
			frames: [0.123456789],
		}),
	);
	assert.equal(df64.format, "float");
	assert.ok(Math.abs(df64.samples[0] - 0.123456789) < 1e-6);
	// Stereo downmix: (L+R)/2.
	const dst = decodeWav(
		buildWav({
			format: 1,
			bits: 16,
			channels: 2,
			rate: 48000,
			frames: [1, -1, 0.5, 0.25],
		}),
	);
	assert.equal(dst.channels, 2);
	assert.equal(dst.samples.length, 2);
	assert.ok(Math.abs(dst.samples[0] - 0) < 1e-4);
	assert.ok(Math.abs(dst.samples[1] - 0.375) < 1e-4);
	// WAVE_FORMAT_EXTENSIBLE wrapping PCM16.
	const dext = decodeWav(
		buildWav({
			format: 1,
			bits: 16,
			channels: 1,
			rate: 48000,
			frames: [0.5],
			extensible: true,
		}),
	);
	assert.equal(dext.format, "pcm");
	assert.ok(Math.abs(dext.samples[0] - 0.5) < 1e-4);
});

test("wav codec: non-48k input is resampled to 48 kHz mono (documented linear resampler)", () => {
	// 24 kHz, 480 samples (10 ms) -> 960 samples at 48 kHz.
	const frames = Array.from({ length: 480 }, (_, i) => Math.sin(i / 10) * 0.5);
	const dec = decodeWav(
		buildWav({ format: 1, bits: 16, channels: 1, rate: 24000, frames }),
	);
	assert.equal(dec.sampleRate, 24000);
	assert.equal(dec.samples.length, 960);
	assert.ok(
		Math.abs(dec.samples[0] - ((frames[0] / 32768) * 32768) / 32768) < 0.01,
	);
	// 44.1 kHz -> length scales by 48000/44100.
	const dec44 = decodeWav(
		buildWav({
			format: 1,
			bits: 16,
			channels: 1,
			rate: 44100,
			frames: new Array(4410).fill(0.1),
		}),
	);
	assert.equal(dec44.samples.length, 4800);
});

test("wav codec: unsupported/malformed inputs reject INVALID_ARGUMENT naming the supported set", () => {
	/**
	 * @param {() => unknown} fn Call expected to throw.
	 * @param {RegExp} pattern Message pattern.
	 * @returns {void}
	 */
	const bad = (fn, pattern) =>
		assert.throws(
			fn,
			(e) =>
				e instanceof ChelseaError && e.code === -1 && pattern.test(e.message),
		);
	// Compressed format (6 = µ-law) — unsupported by contract.
	bad(
		() =>
			decodeWav(
				buildWav({ format: 6, bits: 8, channels: 1, rate: 8000, frames: [0] }),
			),
		/U ISUPPORTED|Unsupported WAV audio format/i,
	);
	// 4 channels.
	bad(
		() =>
			decodeWav(
				buildWav({
					format: 1,
					bits: 16,
					channels: 4,
					rate: 48000,
					frames: [0, 0, 0, 0],
				}),
			),
		/channel count/,
	);
	// Rate out of range (below minimum).
	bad(
		() =>
			decodeWav(
				buildWav({ format: 1, bits: 16, channels: 1, rate: 4000, frames: [0] }),
			),
		/sample rate/,
	);
	// 12-bit PCM — unsupported depth.
	bad(
		() =>
			decodeWav(
				buildWav({
					format: 1,
					bits: 12,
					channels: 1,
					rate: 48000,
					frames: [0],
				}),
			),
		/bit depth/,
	);
	// Not a WAV at all / truncated.
	bad(
		() => decodeWav(Buffer.from("definitely not a wav file......")),
		/RIFF|too small/,
	);
	const good = encodeWav(new Float32Array(100));
	bad(() => decodeWav(good.subarray(0, good.length - 10)), /[Tt]runcated/);
	// Non-finite float samples in file.
	bad(
		() =>
			decodeWav(
				buildWav({
					format: 3,
					bits: 32,
					channels: 1,
					rate: 48000,
					frames: [NaN],
				}),
			),
		/finite/,
	);
	// encodeWav validation.
	bad(() => encodeWav(new Float32Array([Infinity])), /finite/);
	bad(
		() =>
			encodeWav(new Float32Array(1), {
				format: /** @type {"pcm16"} */ (/** @type {unknown} */ ("mp3")),
			}),
		/output format/,
	);
});

test("convertWav (fake handle): stats/timings shape, pad policy, pipeline-depth parity", async () => {
	const input = encodeWav(new Float32Array(2000).fill(0.25));
	const h1 = fakeHandle();
	const r1 = await convertWav(h1, input);
	assert.equal(r1.stats.inputSampleRate, 48000);
	assert.equal(r1.stats.inputSamples, 2000);
	assert.equal(r1.stats.frames, 3); // ceil(2000/960), last zero-padded
	assert.equal(h1.calls.process, 3);
	assert.equal(h1.calls.finish, 1);
	assert.equal(h1.calls.reset, 1);
	// Outputs: 3 echo frames (960 each, scaled) + 3-sample tail.
	assert.equal(r1.stats.outputSamples, 3 * FRAME_SAMPLES + 3);
	assert.equal(r1.stats.finishTailKept, true);
	assert.equal(r1.wav.readUInt32LE(24), 48000);
	assert.ok(Buffer.isBuffer(r1.wav));
	for (const key of [
		"ioMs",
		"decodeMs",
		"initMs",
		"convertMs",
		"encodeMs",
		"totalMs",
	]) {
		assert.equal(typeof r1.timings[key], "number", `${key} is a number`);
		assert.ok(r1.timings[key] >= 0, `${key} >= 0`);
	}
	assert.ok(r1.stats.rtf >= 0);
	// Pipeline depth must not change results (same semantics, FIFO).
	const h2 = fakeHandle();
	const r2 = await convertWav(h2, input, { pipelineDepth: 1 });
	assertExactTypedArrayEqual(r2.wav, r1.wav, "pipelineDepth 1 wav bytes");
	const h3 = fakeHandle();
	const r3 = await convertWav(h3, input, { pipelineDepth: 64 });
	assertExactTypedArrayEqual(r3.wav, r1.wav, "pipelineDepth 64 wav bytes");
	// dropFinishTail: no finish() call, shorter output, still valid WAV.
	const h4 = fakeHandle();
	const r4 = await convertWav(h4, input, { dropFinishTail: true });
	assert.equal(h4.calls.finish, 0);
	assert.equal(r4.stats.outputSamples, 3 * FRAME_SAMPLES);
	assert.equal(r4.stats.finishTailKept, false);
	assert.equal(decodeWav(r4.wav).samples.length, 3 * FRAME_SAMPLES);
});

test("convertWav (fake handle): Buffer and Uint8Array inputs both accepted; bad inputs reject", async () => {
	const samples = new Float32Array(960).fill(0.1);
	const asBuffer = encodeWav(samples);
	const asView = new Uint8Array(
		asBuffer.buffer,
		asBuffer.byteOffset,
		asBuffer.byteLength,
	);
	const r1 = await convertWav(fakeHandle(), asBuffer);
	const r2 = await convertWav(fakeHandle(), asView);
	assertExactTypedArrayEqual(r1.wav, r2.wav, "Buffer vs Uint8Array wav bytes");
	await assert.rejects(
		convertWav(
			fakeHandle(),
			/** @type {Buffer} */ (/** @type {unknown} */ ("nope")),
		),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
	await assert.rejects(
		convertWav(fakeHandle(), Buffer.from("not a wav at all........")),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
	await assert.rejects(
		convertWav(fakeHandle(), asBuffer, { pipelineDepth: 0 }),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
	await assert.rejects(
		convertWav(fakeHandle(), asBuffer, {
			outputFormat: /** @type {"pcm16"} */ (/** @type {unknown} */ ("ogg")),
		}),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
});

// --- Native integration (model-guarded) ---------------------------------

test(
	"native convertWav: equals the direct frame API on the same audio (synthetic embedding)",
	OPTS_NATIVE,
	async () => {
		const samples = new Float32Array(FRAME_SAMPLES * 25);
		let seed = 3;
		for (let i = 0; i < samples.length; i++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			samples[i] = (seed / 1073741824 - 1) * 0.08;
		}
		// Direct baseline via the sync handle.
		const s = new ChelseaSync(MODELS, syntheticEmbedding());
		/** @type {Float32Array[]} */
		const parts = [];
		try {
			for (let f = 0; f < 25; f++) {
				parts.push(
					s.process(
						samples.subarray(f * FRAME_SAMPLES, (f + 1) * FRAME_SAMPLES),
					),
				);
			}
			parts.push(s.finish());
		} finally {
			s.close();
		}
		const total = parts.reduce((a, p) => a + p.length, 0);
		const baseline = new Float32Array(total);
		{
			let o = 0;
			for (const p of parts) {
				baseline.set(p, o);
				o += p.length;
			}
		}
		// convertWav with float32 output must carry the identical samples.
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const res = await convertWav(
				v,
				encodeWav(samples, { format: "float32" }),
				{
					outputFormat: "float32",
				},
			);
			assert.equal(res.stats.frames, 25);
			assert.equal(res.stats.outputSamples, baseline.length);
			assert.equal(res.stats.finishTailKept, true);
			assert.ok(res.stats.rtf > 0);
			const decoded = decodeWav(res.wav);
			assert.equal(decoded.samples.length, baseline.length);
			// Exact parity (Object.is per sample, incl. -0 vs +0), but
			// with bounded diagnostics: assert.deepEqual on these
			// ~68640-sample arrays explodes when they differ.
			assertExactTypedArrayEqual(
				decoded.samples,
				baseline,
				"native convertWav float32 decoded vs direct baseline",
			);
			// pcm16 output: same length, quantized values.
			const res16 = await convertWav(v, encodeWav(samples), {
				outputFormat: "pcm16",
			});
			assert.equal(res16.stats.outputSamples, baseline.length);
			for (const key of [
				"ioMs",
				"decodeMs",
				"initMs",
				"convertMs",
				"encodeMs",
				"totalMs",
			]) {
				assert.equal(typeof res16.timings[key], "number");
			}
			assert.ok(res16.timings.totalMs > 0);
		} finally {
			await v.close();
		}
	},
);
