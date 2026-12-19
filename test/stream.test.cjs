"use strict";

/**
 * Web Streams adapter tests (phase 5).
 *
 * The frame-processor contract (arbitrary chunking, backpressure,
 * final-partial-frame policies, cancellation, error propagation) is
 * tested against a fake async handle — no native addon or models
 * required. Native integration (stream == direct frame API on the
 * real engine) is in the model-guarded block at the bottom.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {
	Chelsea,
	ChelseaError,
	createChelseaTransformStream,
	createChelseaPcmTransformStream,
	syntheticEmbedding,
	FRAME_SAMPLES,
} = require("../lib/index.cjs");

const MODELS = process.env.CHELSEA_TEST_MODELS;
const SKIP_NATIVE =
	!(MODELS && fs.existsSync(MODELS)) &&
	"set CHELSEA_TEST_MODELS to a models directory to run native stream tests";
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
 * Same contract as in test/wav.test.cjs: `assert.deepEqual` on large
 * typed arrays that differ at many positions makes Node build a
 * whole-array diff on failure (observed >150 s / ~3 GiB for 68640
 * samples). This helper preserves `deepStrictEqual` sample semantics
 * (`Object.is` per element: NaN equals NaN, `-0` differs from `+0`)
 * with a single O(n) scan and, on mismatch, fails fast naming only
 * the length and first mismatching index.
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
 * Fake async handle: process() echoes a scaled copy of the frame
 * (length-preserving, so output counts are predictable), finish()
 * returns a fixed tail. Records every call for assertions.
 */
function fakeHandle() {
	/** @type {{ process: number, finish: number, reset: number, frames: Float32Array[] }} */
	const calls = { process: 0, finish: 0, reset: 0, frames: [] };
	return {
		calls,
		/**
		 * @param {Float32Array} frame Incoming frame.
		 * @returns {Promise<Float32Array>} Scaled copy.
		 */
		async process(frame) {
			calls.process++;
			calls.frames.push(Float32Array.from(frame));
			return Float32Array.from(frame, (v) => v * 2);
		},
		/**
		 * @returns {Promise<Float32Array>} Fixed 3-sample tail.
		 */
		async finish() {
			calls.finish++;
			return new Float32Array([7, 8, 9]);
		},
		/**
		 * @returns {Promise<void>} Nothing.
		 */
		async reset() {
			calls.reset++;
		},
	};
}

/**
 * Drain a readable stream to concatenated Float32Array samples.
 *
 * @param {ReadableStream<Float32Array>} readable Stream to drain.
 * @returns {Promise<Float32Array>} All chunks concatenated.
 */
async function drainF32(readable) {
	/** @type {Float32Array[]} */
	const chunks = [];
	for await (const chunk of readable) chunks.push(chunk);
	const total = chunks.reduce((a, c) => a + c.length, 0);
	const out = new Float32Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.length;
	}
	return out;
}

/**
 * Drain a readable byte stream to one Buffer.
 *
 * @param {ReadableStream<Uint8Array>} readable Stream to drain.
 * @returns {Promise<Buffer>} All bytes concatenated.
 */
async function drainBytes(readable) {
	/** @type {Uint8Array[]} */
	const chunks = [];
	for await (const chunk of readable) chunks.push(chunk);
	return Buffer.concat(chunks);
}

/**
 * Encode Float32 samples as f32le bytes.
 *
 * @param {Float32Array} samples Samples to encode.
 * @returns {Buffer} f32le bytes.
 */
function f32le(samples) {
	const b = Buffer.alloc(samples.length * 4);
	for (let i = 0; i < samples.length; i++) b.writeFloatLE(samples[i], i * 4);
	return b;
}

/**
 * Decode f32le bytes to Float32 samples.
 *
 * @param {Uint8Array} bytes Bytes to decode (multiple of 4).
 * @returns {Float32Array} Decoded samples.
 */
function fromF32le(bytes) {
	const aligned = new ArrayBuffer(bytes.length);
	new Uint8Array(aligned).set(bytes);
	return new Float32Array(aligned);
}

test("stream: arbitrary chunk sizes reassemble into frames (pad policy)", async () => {
	const h = fakeHandle();
	const input = new Float32Array(5000);
	for (let i = 0; i < input.length; i++) input[i] = (i % 7) * 0.01;
	const { readable, writable } = createChelseaTransformStream(h);
	const writer = writable.getWriter();
	const reading = drainF32(readable);
	// Irregular splits incl. 0-length and 1-sample chunks.
	const sizes = [1, 479, 0, 481, 960, 2000, 1079];
	let off = 0;
	for (const size of sizes) {
		await writer.write(input.subarray(off, off + size));
		off += size;
	}
	assert.equal(off, input.length);
	await writer.close();
	const out = await reading;
	// 5000 samples -> 6 frames (5 full + 1 padded); outputs = 6*960 + 3 tail.
	assert.equal(h.calls.process, 6);
	assert.equal(h.calls.finish, 1);
	assert.equal(out.length, 6 * FRAME_SAMPLES + 3);
	// First 5 frames are the scaled input; 6th frame input part is
	// input[4800..5000] then zeros (pad), scaled x2 in output.
	const expectedHead = Float32Array.from(input.subarray(0, 4800), (v) => v * 2);
	assertExactTypedArrayEqual(
		out.subarray(0, 4800),
		expectedHead,
		"stream head frames",
	);
	assertExactTypedArrayEqual(
		out.subarray(4800, 5000),
		Float32Array.from(input.subarray(4800), (v) => v * 2),
		"stream padded frame input part",
	);
	assert.ok(out.subarray(5000, 5760).every((v) => v === 0));
	assertExactTypedArrayEqual(
		out.subarray(5760),
		new Float32Array([7, 8, 9]),
		"stream finish tail",
	);
});

test("stream: truncate policy drops the final partial frame; finish tail still appended", async () => {
	const h = fakeHandle();
	const { readable, writable } = createChelseaTransformStream(h, {
		finalFramePolicy: "truncate",
	});
	const writer = writable.getWriter();
	const reading = drainF32(readable);
	await writer.write(new Float32Array(1000).fill(0.5)); // 1 frame + 40 leftovers
	await writer.close();
	const out = await reading;
	assert.equal(h.calls.process, 1);
	assert.equal(h.calls.finish, 1);
	assert.equal(out.length, FRAME_SAMPLES + 3);
});

test("stream: error policy rejects flush on a partial frame", async () => {
	const h = fakeHandle();
	const { readable, writable } = createChelseaTransformStream(h, {
		finalFramePolicy: "error",
	});
	const writer = writable.getWriter();
	const reading = drainF32(readable).catch((e) => e);
	await writer.write(new Float32Array(100));
	await assert.rejects(writer.close(), /Final partial frame/);
	const readErr = await reading;
	assert.ok(readErr instanceof ChelseaError);
	// No frame was processed; finish() must not run after the policy error.
	assert.equal(h.calls.process, 0);
	assert.equal(h.calls.finish, 0);
});

test("stream: allowFinishTail:false skips finish() entirely", async () => {
	const h = fakeHandle();
	const { readable, writable } = createChelseaTransformStream(h, {
		allowFinishTail: false,
	});
	const writer = writable.getWriter();
	const reading = drainF32(readable);
	await writer.write(new Float32Array(FRAME_SAMPLES).fill(1));
	await writer.close();
	const out = await reading;
	assert.equal(h.calls.finish, 0);
	assert.equal(out.length, FRAME_SAMPLES);
});

test("stream: backpressure — write promises wait for engine work, not just enqueue", async () => {
	let release = () => {};
	const gate = new Promise((res) => {
		release = res;
	});
	const h = {
		calls: { process: 0, finish: 0 },
		/**
		 * @param {Float32Array} frame Blocked until released.
		 * @returns {Promise<Float32Array>} Echo.
		 */
		async process(frame) {
			h.calls.process++;
			await gate;
			return Float32Array.from(frame);
		},
		/**
		 * @returns {Promise<Float32Array>} Empty tail.
		 */
		async finish() {
			h.calls.finish++;
			return new Float32Array(0);
		},
		/**
		 * @returns {Promise<void>} Nothing.
		 */
		async reset() {},
	};
	const { readable, writable } = createChelseaTransformStream(h);
	const writer = writable.getWriter();
	const reading = drainF32(readable);
	let writeSettled = false;
	const writeP = writer.write(new Float32Array(FRAME_SAMPLES)).then(() => {
		writeSettled = true;
	});
	// Give the pipeline a chance to run: the frame is in the engine,
	// but the write must NOT resolve until the engine answers.
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(writeSettled, false);
	assert.equal(h.calls.process, 1);
	release();
	await writeP;
	assert.equal(writeSettled, true);
	await writer.close();
	assert.equal((await reading).length, FRAME_SAMPLES);
});

test("stream: reader cancellation stops the pipeline; handle left unclosed", async () => {
	const h = fakeHandle();
	const { readable, writable } = createChelseaTransformStream(h);
	const writer = writable.getWriter();
	const reader = readable.getReader();
	await writer.write(new Float32Array(FRAME_SAMPLES * 2).fill(0.25));
	const first = await reader.read();
	assert.equal(first.done, false);
	assert.equal(first.value.length, FRAME_SAMPLES);
	await reader.cancel("test cancel");
	// Write after cancel: the WHATWG stream layer rejects with the
	// stream's stored error (a String wrapper here), NOT our
	// processor's ChelseaError — either way it rejects and the
	// pipeline makes no further engine calls. (Writes queued *before*
	// cancellation DO reject with the processor's INVALID_STATE; see
	// the in-flight cancellation behaviour in lib/stream.cjs.)
	const processBefore = h.calls.process;
	await assert.rejects(writer.write(new Float32Array(FRAME_SAMPLES)));
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(h.calls.process, processBefore);
	// The underlying handle is NOT closed by cancellation: still usable
	// after reset (documented contract).
	await h.reset();
	assert.equal(h.calls.reset, 1);
	const y = await h.process(new Float32Array(FRAME_SAMPLES));
	assert.equal(y.length, FRAME_SAMPLES);
});

test("stream: engine errors error the stream and queued writes reject", async () => {
	const boom = new ChelseaError(-5, "engine exploded");
	const h = {
		/**
		 * @returns {Promise<Float32Array>} Always rejects.
		 */
		async process() {
			throw boom;
		},
		/**
		 * @returns {Promise<Float32Array>} Empty.
		 */
		async finish() {
			return new Float32Array(0);
		},
		/**
		 * @returns {Promise<void>} Nothing.
		 */
		async reset() {},
	};
	const { readable, writable } = createChelseaTransformStream(h);
	const writer = writable.getWriter();
	const reader = readable.getReader();
	await assert.rejects(
		writer.write(new Float32Array(FRAME_SAMPLES)),
		(e) => e === boom,
	);
	await assert.rejects(reader.read(), (e) => e === boom);
});

test("stream: invalid inputs are rejected as ChelseaError INVALID_ARGUMENT", async () => {
	const h = fakeHandle();
	const { readable, writable } = createChelseaTransformStream(h);
	const writer = writable.getWriter();
	const reading = drainF32(readable).catch((e) => e);
	await assert.rejects(
		writer.write(
			/** @type {Float32Array} */ (/** @type {unknown} */ ([1, 2, 3])),
		),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
	const readErr = await reading;
	assert.ok(readErr instanceof ChelseaError);
	// Non-finite samples.
	const s2 = createChelseaTransformStream(fakeHandle());
	const w2 = s2.writable.getWriter();
	const bad = new Float32Array(FRAME_SAMPLES);
	bad[5] = NaN;
	const reading2 = drainF32(s2.readable).catch((e) => e);
	await assert.rejects(
		w2.write(bad),
		(e) =>
			e instanceof ChelseaError && e.code === -1 && /finite/.test(e.message),
	);
	assert.ok((await reading2) instanceof ChelseaError);
	// Bad handle / bad options throw synchronously from the factory.
	assert.throws(
		() => createChelseaTransformStream(/** @type {never} */ (null)),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
	assert.throws(
		() =>
			createChelseaTransformStream(h, {
				finalFramePolicy: /** @type {"pad"} */ (
					/** @type {unknown} */ ("bogus")
				),
			}),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
});

test("pcm stream: f32le split across chunks (inside samples) reassembles correctly", async () => {
	const h = fakeHandle();
	const input = new Float32Array(2345);
	for (let i = 0; i < input.length; i++) input[i] = Math.sin(i / 10) * 0.3;
	const bytes = f32le(input);
	const { readable, writable } = createChelseaPcmTransformStream(h);
	const writer = writable.getWriter();
	const reading = drainBytes(readable);
	// Byte-wise splits incl. mid-sample boundaries.
	const sizes = [1, 3, 5, 7, 4000];
	let off = 0;
	for (const size of sizes) {
		await writer.write(bytes.subarray(off, off + size));
		off += size;
	}
	await writer.write(bytes.subarray(off));
	await writer.close();
	const outBytes = await reading;
	assert.equal(outBytes.length % 4, 0);
	const out = fromF32le(outBytes);
	// 2345 samples -> 3 frames (2 full + 1 padded) -> 3*960 + 3 tail.
	assert.equal(h.calls.process, 3);
	assert.equal(out.length, 3 * FRAME_SAMPLES + 3);
	const expected = Float32Array.from(input, (v) => v * 2);
	assertExactTypedArrayEqual(
		out.subarray(0, input.length),
		expected,
		"pcm stream reassembled samples",
	);
	assertExactTypedArrayEqual(
		out.subarray(out.length - 3),
		new Float32Array([7, 8, 9]),
		"pcm stream finish tail",
	);
});

test("pcm stream: -0 survives f32le encoding bit-exactly", async () => {
	// Regression: the byte encoder used `samples[i] || 0`, turning
	// -0 into +0 (native engine output contains many -0 samples).
	const h = fakeHandle();
	const input = new Float32Array(FRAME_SAMPLES);
	input[0] = -0;
	input[1] = 0;
	input[2] = -0.5;
	const { readable, writable } = createChelseaPcmTransformStream(h);
	const writer = writable.getWriter();
	const reading = drainBytes(readable);
	await writer.write(f32le(input));
	await writer.close();
	const out = fromF32le(await reading);
	assert.ok(Object.is(out[0], -0), "index 0 stays -0 after x2 scale");
	assert.ok(Object.is(out[1], 0), "index 1 stays +0");
	assertExactTypedArrayEqual(
		out.subarray(0, FRAME_SAMPLES),
		Float32Array.from(input, (v) => v * 2),
		"pcm stream -0 frame",
	);
});

test("pcm stream: truncated final sample follows finalFramePolicy", async () => {
	// error: 1 trailing byte at flush errors the stream.
	{
		const h = fakeHandle();
		const { readable, writable } = createChelseaPcmTransformStream(h, {
			finalFramePolicy: "error",
		});
		const writer = writable.getWriter();
		const reading = drainBytes(readable).catch((e) => e);
		await writer.write(new Uint8Array([0, 0, 0])); // 3/4 of a sample
		await assert.rejects(writer.close(), /Truncated f32le sample/);
		assert.ok((await reading) instanceof ChelseaError);
	}
	// truncate: trailing bytes dropped, no sample produced.
	{
		const h = fakeHandle();
		const { readable, writable } = createChelseaPcmTransformStream(h, {
			finalFramePolicy: "truncate",
			allowFinishTail: false,
		});
		const writer = writable.getWriter();
		const reading = drainBytes(readable);
		await writer.write(f32le(new Float32Array(FRAME_SAMPLES).fill(0.5)));
		await writer.write(new Uint8Array([1, 2]));
		await writer.close();
		const out = await reading;
		assert.equal(h.calls.process, 1);
		assert.equal(out.length, FRAME_SAMPLES * 4);
	}
});

test("pcm stream: non-finite decoded samples error the stream", async () => {
	const h = fakeHandle();
	const { readable, writable } = createChelseaPcmTransformStream(h);
	const writer = writable.getWriter();
	const reading = drainBytes(readable).catch((e) => e);
	const bad = Buffer.alloc(FRAME_SAMPLES * 4);
	bad.writeFloatLE(NaN, 40);
	await assert.rejects(
		writer.write(bad),
		(e) => e instanceof ChelseaError && e.code === -1,
	);
	assert.ok((await reading) instanceof ChelseaError);
	assert.equal(h.calls.process, 0);
});

test("stream: empty input still flushes the finish tail (pad) or nothing (drop tail)", async () => {
	{
		const h = fakeHandle();
		const { readable, writable } = createChelseaTransformStream(h);
		const writer = writable.getWriter();
		const reading = drainF32(readable);
		await writer.close();
		const out = await reading;
		assert.equal(h.calls.process, 0);
		assert.equal(h.calls.finish, 1);
		assert.equal(out.length, 3);
	}
	{
		const h = fakeHandle();
		const { readable, writable } = createChelseaTransformStream(h, {
			allowFinishTail: false,
		});
		const writer = writable.getWriter();
		const reading = drainF32(readable);
		await writer.close();
		assert.equal((await reading).length, 0);
		assert.equal(h.calls.finish, 0);
	}
});

// --- Native integration (model-guarded) ---------------------------------

test(
	"native stream: TransformStream output equals the direct frame API (synthetic embedding)",
	OPTS_NATIVE,
	async () => {
		const input = new Float32Array(FRAME_SAMPLES * 30);
		let seed = 7;
		for (let i = 0; i < input.length; i++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			input[i] = (seed / 1073741824 - 1) * 0.1;
		}
		// Direct frame API baseline (sync handle).
		const syncMod = await import("../lib/index.cjs")
			.then((m) => m)
			.catch(() => null);
		void syncMod;
		const { ChelseaSync } = require("../lib/index.cjs");
		const s = new ChelseaSync(MODELS, syntheticEmbedding());
		/** @type {Float32Array[]} */
		const baselineParts = [];
		try {
			for (let f = 0; f < 30; f++) {
				baselineParts.push(
					s.process(input.subarray(f * FRAME_SAMPLES, (f + 1) * FRAME_SAMPLES)),
				);
			}
			baselineParts.push(s.finish());
		} finally {
			s.close();
		}
		const baselineLen = baselineParts.reduce((a, p) => a + p.length, 0);
		const baseline = new Float32Array(baselineLen);
		{
			let o = 0;
			for (const p of baselineParts) {
				baseline.set(p, o);
				o += p.length;
			}
		}
		// Stream over the async worker, irregular chunking.
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const { readable, writable } = createChelseaTransformStream(v);
			const writer = writable.getWriter();
			const reading = drainF32(readable);
			const sizes = [100, 860, 960, 5000, 1];
			let off = 0;
			for (const size of sizes) {
				await writer.write(input.subarray(off, off + size));
				off += size;
			}
			await writer.write(input.subarray(off));
			await writer.close();
			const streamed = await reading;
			assert.equal(streamed.length, baseline.length);
			assertExactTypedArrayEqual(
				streamed,
				baseline,
				"native stream vs direct baseline",
			);
			assert.ok(streamed.every(Number.isFinite));
		} finally {
			await v.close();
		}
	},
);

test(
	"native stream: closing the handle mid-stream errors the stream (INVALID_STATE)",
	OPTS_NATIVE,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		const { readable, writable } = createChelseaTransformStream(v);
		const writer = writable.getWriter();
		const reader = readable.getReader();
		// Gate on the engine accepting work: close() must be issued while
		// a process() is queued or in flight. close() marks the handle
		// closed immediately, so the queued process rejects INVALID_STATE
		// without ever waiting; the in-flight write and the next read must
		// surface that ChelseaError, and no hang is allowed.
		await writer.write(new Float32Array(FRAME_SAMPLES * 2));
		const pending = writer.write(new Float32Array(FRAME_SAMPLES * 40));
		pending.catch(() => {});
		await v.close();
		await assert.rejects(
			pending,
			(e) => e instanceof ChelseaError && (e.code === -2 || e.code === -5),
		);
		// The readable side is errored with the same ChelseaError.
		let sawError = false;
		try {
			for (;;) {
				const r = await reader.read();
				if (r.done) break;
			}
		} catch (e) {
			sawError = e instanceof ChelseaError;
		}
		assert.ok(
			sawError,
			"readable side errors with ChelseaError after handle close",
		);
	},
);
