"use strict";

/**
 * Offline WAV conversion on top of the asynchronous `Chelsea` handle.
 *
 * This module is pure JavaScript framing/format code around the same
 * worker-backed 960-sample frame API — no inference is duplicated, and
 * there is no real-time pacing: frames are issued as fast as the
 * worker drains them (see `pipelineDepth`).
 *
 * ## Supported input formats (explicit contract)
 *
 * `decodeWav` accepts RIFF/WAVE files with:
 *
 * - Audio formats: integer PCM (`1`) at 8 (unsigned), 16, 24, or
 *   32 bits; IEEE float (`3`) at 32 or 64 bits; and
 *   WAVE_FORMAT_EXTENSIBLE (`0xFFFE`) whose SubFormat GUID resolves to
 *   PCM or float (the widely-used DAW export form).
 * - Channels: 1 (mono, used as-is) or 2 (stereo, downmixed by
 *   averaging `(L + R) / 2`). Other channel counts are rejected.
 * - Sample rates: any integer rate in 8000…192000 Hz. 48000 Hz passes
 *   through untouched; other rates are resampled to 48000 Hz by linear
 *   interpolation (documented convenience resampler — for production
 *   quality, pre-convert with a high-quality resampler such as
 *   ffmpeg's soxr and hand `convertWav` a 48 kHz file).
 * - The `data` chunk size must be a multiple of the block alignment;
 *   trailing chunks after `data` are ignored. Decoded samples must be
 *   finite (float ±Inf/NaN in the file are rejected).
 *
 * Anything else (compressed formats such as µ-law/ADPCM, RF64,
 * truncated files, missing `fmt `/`data` chunks) is rejected with
 * ChelseaError INVALID_ARGUMENT naming the supported set.
 *
 * ## Output formats
 *
 * `encodeWav`/`convertWav` write canonical 48 kHz mono WAV:
 * `"pcm16"` (default; samples clamped to [-1, 1] and rounded to the
 * nearest int16 step) or `"float32"` (raw IEEE samples, no clamping).
 * `convertWav` always emits 48 kHz because the engine is a 48 kHz
 * pipeline.
 *
 * ## Length policy (explicit)
 *
 * Input samples are grouped into 960-sample frames; a final partial
 * frame is zero-padded and processed (the same `"pad"` policy as the
 * stream adapters). Conversion output is the concatenation of engine
 * outputs — its length is **not** the input length: the engine holds
 * lookahead, emits variable-length output per frame, and `finish()`
 * appends a drain tail (unless `dropFinishTail` is set, in which case
 * `finish()` is not called and the ending is truncated by roughly the
 * tail's worth of audio). See `lib/stream.cjs` for the measured
 * behaviour.
 *
 * ## Timings
 *
 * `convertWav` reports wall-clock milliseconds:
 *
 * - `ioMs` — materializing the caller's byte view as a `Buffer`
 *   (the caller's own `node:fs/promises` read is outside this API and
 *   is not timed here; the benchmark script times file IO separately).
 * - `decodeMs` — WAV parse + sample conversion + downmix + resample.
 * - `initMs` — option validation + engine `reset()` (clean slate).
 * - `convertMs` — the inference loop (`process()` frames + `finish()`).
 *   This is the number behind RTF; no pacing is added.
 * - `encodeMs` — output sample concatenation + WAV encoding.
 * - `totalMs` — end-to-end inside `convertWav`.
 *
 * RTF (real-time factor) in `stats.rtf` is `convertMs` divided by the
 * output audio duration in ms: RTF < 1 means faster than real time.
 * It makes **no** comparison or promise relative to any other engine
 * (in particular not Beatrice).
 *
 * ## Batching investigation note
 *
 * Frames may be issued ahead of their results (`pipelineDepth`, the
 * number of `process()` calls in flight at once). Because the async
 * handle serializes calls per handle in FIFO order on its worker,
 * issue-ahead can only overlap message-passing overhead with engine
 * work — it cannot change model semantics, ordering, or results.
 * Locally measured (see README + `scripts/benchmark-offline.cjs`):
 * issue-ahead gave no reliable throughput gain over strict sequential
 * awaiting on this engine (it slightly hurt in one probe), so the
 * default is a small bounded window (`16`) and `1` reproduces strict
 * sequential semantics exactly. Results are identical for every depth.
 */

const {
	FRAME_SAMPLES,
	assertAsyncHandle,
	assertFiniteSamples,
	invalidArg,
} = require("./errors.cjs");

/** Engine/output sample rate (Hz). The pipeline is 48 kHz mono throughout. */
const SAMPLE_RATE = 48000;
/** Minimum accepted input sample rate (Hz). */
const MIN_SAMPLE_RATE = 8000;
/** Maximum accepted input sample rate (Hz). */
const MAX_SAMPLE_RATE = 192000;
/** Default number of in-flight `process()` calls in `convertWav`. */
const DEFAULT_PIPELINE_DEPTH = 16;

/**
 * Summary of a decoded WAV file.
 *
 * @typedef {object} DecodedWav
 * @property {Float32Array} samples Mono samples (downmixed, resampled to 48 kHz when needed), finite.
 * @property {number} channels Input channel count (1 or 2).
 * @property {number} sampleRate Input sample rate (Hz).
 * @property {"pcm" | "float"} format Resolved audio format kind.
 * @property {number} bitsPerSample Input bits per sample.
 * @property {number} inputFrames Sample frames in the file (per channel, pre-resample).
 */

/**
 * Human-readable type label for error messages (constructor name when
 * the value is an object, otherwise its typeof).
 *
 * @param {unknown} value Value to label.
 * @returns {string} Label for error messages.
 */
function ctorNameOf(value) {
	if (value && typeof value === "object") {
		return value.constructor?.name ?? "object";
	}
	return typeof value;
}

/**
 * Read a 4-byte ASCII tag from a byte buffer.
 *
 * @param {Uint8Array} bytes Buffer to read from.
 * @param {number} off Byte offset.
 * @returns {string} The tag (may contain replacement chars if binary).
 */
function readTag(bytes, off) {
	return String.fromCharCode(
		bytes[off] || 0,
		bytes[off + 1] || 0,
		bytes[off + 2] || 0,
		bytes[off + 3] || 0,
	);
}

/**
 * Decode one channel-interleaved sample to float32-range mono *before*
 * downmixing. Handles every supported (format, bits) pair.
 *
 * @param {Uint8Array} data The `data` chunk bytes (view).
 * @param {number} byteOff Byte offset of this sample.
 * @param {"pcm" | "float"} format Resolved format kind.
 * @param {number} bits Bits per sample.
 * @returns {number} Decoded sample value.
 */
function decodeSample(data, byteOff, format, bits) {
	if (format === "float") {
		const view = new DataView(
			data.buffer,
			data.byteOffset + byteOff,
			bits === 32 ? 4 : 8,
		);
		return bits === 32 ? view.getFloat32(0, true) : view.getFloat64(0, true);
	}
	switch (bits) {
		case 8:
			return ((data[byteOff] || 0) - 128) / 128;
		case 16: {
			const lo = data[byteOff] || 0;
			const hi = data[byteOff + 1] || 0;
			let v = lo | (hi << 8);
			if (v >= 0x8000) v -= 0x10000;
			return v / 32768;
		}
		case 24: {
			let v =
				(data[byteOff] || 0) |
				((data[byteOff + 1] || 0) << 8) |
				((data[byteOff + 2] || 0) << 16);
			if (v >= 0x800000) v -= 0x1000000;
			return v / 8388608;
		}
		default: {
			// 32-bit signed PCM.
			const b0 = data[byteOff] || 0;
			const b1 = data[byteOff + 1] || 0;
			const b2 = data[byteOff + 2] || 0;
			const b3 = data[byteOff + 3] || 0;
			let v = b0 | (b1 << 8) | (b2 << 16);
			v += b3 << 24;
			return v / 2147483648;
		}
	}
}

/**
 * Resample mono samples from `fromRate` to 48000 Hz by linear
 * interpolation. Endpoints are preserved (first sample exact, last
 * output sample at-or-before the last input sample). This is a
 * documented convenience resampler, not a high-quality SRC.
 *
 * @param {Float32Array} samples Mono samples at `fromRate`.
 * @param {number} fromRate Input rate (Hz), != 48000.
 * @returns {Float32Array} Samples at 48000 Hz.
 */
function resampleLinear48000(samples, fromRate) {
	const outLen = Math.round((samples.length * SAMPLE_RATE) / fromRate);
	const out = new Float32Array(outLen);
	if (samples.length === 0) return out;
	const step = fromRate / SAMPLE_RATE;
	for (let i = 0; i < outLen; i++) {
		const pos = i * step;
		const j = Math.floor(pos);
		const frac = pos - j;
		const a = samples[Math.min(j, samples.length - 1)] || 0;
		const b = samples[Math.min(j + 1, samples.length - 1)] || 0;
		out[i] = a + (b - a) * frac;
	}
	return out;
}

/**
 * Decode WAV bytes (Buffer/Uint8Array) to mono 48 kHz float samples.
 * See the module docstring for the explicit supported-format contract.
 *
 * @param {Buffer | Uint8Array} input Complete WAV file bytes.
 * @returns {DecodedWav} Decoded mono samples plus input metadata.
 * @throws {ChelseaError} INVALID_ARGUMENT on any unsupported/malformed input.
 * @example
 * ```js
 * const { samples, sampleRate } = decodeWav(await fs.readFile('in.wav'));
 * ```
 */
function decodeWav(input) {
	if (!(input instanceof Uint8Array)) {
		throw invalidArg(
			`WAV input must be a Buffer/Uint8Array (got ${ctorNameOf(input)})`,
		);
	}
	const bytes = input;
	// `noUncheckedIndexedAccess` makes every indexed read possibly
	// undefined; the bounds checks below guarantee real bytes, so the
	// `|| 0` fallbacks elsewhere are for the type checker only.
	if (bytes.length < 44) {
		throw invalidArg(
			`WAV input too small (${bytes.length} bytes): a RIFF/WAVE header plus fmt and data chunks are required`,
		);
	}
	if (readTag(bytes, 0) !== "RIFF" || readTag(bytes, 8) !== "WAVE") {
		throw invalidArg(
			"WAV input must start with RIFF/WAVE (RF64 and non-WAV files are not supported)",
		);
	}
	/** @type {{ audioFormat: number, channels: number, sampleRate: number, blockAlign: number, bitsPerSample: number, subFormat: number } | null} */
	let fmt = null;
	/** @type {{ start: number, length: number } | null} */
	let dataChunk = null;
	let off = 12;
	while (off + 8 <= bytes.length) {
		const tag = readTag(bytes, off);
		const size =
			(bytes[off + 4] || 0) |
			((bytes[off + 5] || 0) << 8) |
			((bytes[off + 6] || 0) << 16) |
			((bytes[off + 7] || 0) << 24);
		const body = off + 8;
		if (size < 0 || body + size > bytes.length) {
			throw invalidArg(
				`Truncated WAV: chunk "${tag}" at offset ${off} declares ${size} bytes but the file has ${bytes.length}`,
			);
		}
		if (tag === "fmt " && fmt === null) {
			if (size < 16) {
				throw invalidArg(
					`Malformed WAV fmt chunk: ${size} bytes (minimum 16 required)`,
				);
			}
			const u16 = (/** @type {number} */ o) =>
				(bytes[o] || 0) | ((bytes[o + 1] || 0) << 8);
			const u32 = (/** @type {number} */ o) =>
				(bytes[o] || 0) |
				((bytes[o + 1] || 0) << 8) |
				((bytes[o + 2] || 0) << 16) |
				((bytes[o + 3] || 0) << 24);
			fmt = {
				audioFormat: u16(body),
				channels: u16(body + 2),
				sampleRate: u32(body + 4),
				blockAlign: u16(body + 12),
				bitsPerSample: u16(body + 14),
				// WAVE_FORMAT_EXTENSIBLE SubFormat GUID first two bytes
				// (little-endian format tag) at fmt+24; 0 for plain fmt.
				subFormat: size >= 26 ? u16(body + 24) : 0,
			};
		} else if (tag === "data" && dataChunk === null) {
			dataChunk = { start: body, length: size };
			break; // audio data found; trailing chunks (LIST etc.) are ignored
		}
		off = body + size + (size % 2);
	}
	if (fmt === null) throw invalidArg("WAV input has no fmt chunk");
	if (dataChunk === null) throw invalidArg("WAV input has no data chunk");

	const effectiveFormat =
		fmt.audioFormat === 0xfffe ? fmt.subFormat : fmt.audioFormat;
	/** @type {"pcm" | "float"} */
	let format;
	if (effectiveFormat === 1) format = "pcm";
	else if (effectiveFormat === 3) format = "float";
	else {
		throw invalidArg(
			`Unsupported WAV audio format ${effectiveFormat} (0x${effectiveFormat.toString(16)}): supported formats are integer PCM (8/16/24/32-bit) and IEEE float (32/64-bit), optionally WAVE_FORMAT_EXTENSIBLE wrapping them`,
		);
	}
	const bitsOk =
		format === "pcm"
			? [8, 16, 24, 32].includes(fmt.bitsPerSample)
			: [32, 64].includes(fmt.bitsPerSample);
	if (!bitsOk) {
		throw invalidArg(
			`Unsupported WAV bit depth ${fmt.bitsPerSample} for ${format}: supported bit depths are ${format === "pcm" ? "8/16/24/32 (PCM)" : "32/64 (float)"}`,
		);
	}
	if (fmt.channels !== 1 && fmt.channels !== 2) {
		throw invalidArg(
			`Unsupported WAV channel count ${fmt.channels}: supported channel counts are 1 (mono) and 2 (stereo, averaged to mono)`,
		);
	}
	if (
		!Number.isInteger(fmt.sampleRate) ||
		fmt.sampleRate < MIN_SAMPLE_RATE ||
		fmt.sampleRate > MAX_SAMPLE_RATE
	) {
		throw invalidArg(
			`Unsupported WAV sample rate ${fmt.sampleRate} Hz: supported rates are ${MIN_SAMPLE_RATE}…${MAX_SAMPLE_RATE} Hz (resampled to 48000 Hz; 48000 passes through)`,
		);
	}
	const bytesPerSample = fmt.bitsPerSample / 8;
	const expectedAlign = bytesPerSample * fmt.channels;
	if (fmt.blockAlign !== expectedAlign) {
		throw invalidArg(
			`Malformed WAV fmt chunk: blockAlign ${fmt.blockAlign} does not match ${fmt.bitsPerSample}-bit × ${fmt.channels} channel(s) (expected ${expectedAlign})`,
		);
	}
	if (dataChunk.length % fmt.blockAlign !== 0) {
		throw invalidArg(
			`Malformed WAV data chunk: ${dataChunk.length} bytes is not a multiple of the block alignment (${fmt.blockAlign})`,
		);
	}
	const inputFrames = dataChunk.length / fmt.blockAlign;
	const data = bytes.subarray(
		dataChunk.start,
		dataChunk.start + dataChunk.length,
	);
	/** @type {Float32Array} */
	let mono = new Float32Array(inputFrames);
	for (let f = 0; f < inputFrames; f++) {
		const base = f * fmt.blockAlign;
		if (fmt.channels === 1) {
			mono[f] = decodeSample(data, base, format, fmt.bitsPerSample);
		} else {
			const l = decodeSample(data, base, format, fmt.bitsPerSample);
			const r = decodeSample(
				data,
				base + bytesPerSample,
				format,
				fmt.bitsPerSample,
			);
			mono[f] = (l + r) / 2;
		}
	}
	assertFiniteSamples(mono, "Decoded WAV samples");
	if (fmt.sampleRate !== SAMPLE_RATE) {
		mono = resampleLinear48000(mono, fmt.sampleRate);
	}
	return {
		samples: mono,
		channels: fmt.channels,
		sampleRate: fmt.sampleRate,
		format,
		bitsPerSample: fmt.bitsPerSample,
		inputFrames,
	};
}

/**
 * Encode mono samples as a canonical 48 kHz WAV file.
 *
 * @param {Float32Array} samples Finite mono samples (any length, incl. 0).
 * @param {{ format?: "pcm16" | "float32" }} [options] Output format (default `"pcm16"`).
 * @returns {Buffer} Complete WAV file bytes.
 * @throws {ChelseaError} INVALID_ARGUMENT on bad samples/format.
 * @example
 * ```js
 * const bytes = encodeWav(samples, { format: 'float32' });
 * await fs.writeFile('out.wav', bytes);
 * ```
 */
function encodeWav(samples, options) {
	if (!(samples instanceof Float32Array)) {
		throw invalidArg(
			`encodeWav samples must be a Float32Array (got ${ctorNameOf(samples)})`,
		);
	}
	assertFiniteSamples(samples, "WAV output samples");
	const format = options?.format ?? "pcm16";
	if (format !== "pcm16" && format !== "float32") {
		throw invalidArg(
			`Unsupported WAV output format ${JSON.stringify(format)}: supported output formats are "pcm16" and "float32" (48 kHz mono)`,
		);
	}
	const isFloat = format === "float32";
	const bytesPerSample = isFloat ? 4 : 2;
	const dataBytes = samples.length * bytesPerSample;
	const out = Buffer.alloc(44 + dataBytes);
	/**
	 * @param {number} off Byte offset.
	 * @param {string} t Four-character tag.
	 * @returns {void}
	 */
	const tag = (off, t) => {
		for (let i = 0; i < 4; i++) out[off + i] = t.charCodeAt(i);
	};
	tag(0, "RIFF");
	out.writeUInt32LE(36 + dataBytes, 4);
	tag(8, "WAVE");
	tag(12, "fmt ");
	out.writeUInt32LE(16, 16);
	out.writeUInt16LE(isFloat ? 3 : 1, 20);
	out.writeUInt16LE(1, 22);
	out.writeUInt32LE(SAMPLE_RATE, 24);
	out.writeUInt32LE(SAMPLE_RATE * bytesPerSample, 28);
	out.writeUInt16LE(bytesPerSample, 32);
	out.writeUInt16LE(bytesPerSample * 8, 34);
	tag(36, "data");
	out.writeUInt32LE(dataBytes, 40);
	if (isFloat) {
		for (let i = 0; i < samples.length; i++) {
			// `?? 0`, not `|| 0`: -0 is falsy and would be normalized to
			// +0, breaking the raw-IEEE bit-exact round-trip.
			out.writeFloatLE(samples[i] ?? 0, 44 + i * 4);
		}
	} else {
		for (let i = 0; i < samples.length; i++) {
			const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
			out.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
		}
	}
	return out;
}

/**
 * Options for {@link convertWav}.
 *
 * @typedef {object} ConvertWavOptions
 * @property {"pcm16" | "float32"} [outputFormat] Output WAV format (default `"pcm16"`, 48 kHz mono).
 * @property {boolean} [dropFinishTail] When true, skip the engine `finish()` tail (truncated ending, faster). Default false (tail kept, identical to the frame API).
 * @property {number} [pipelineDepth] In-flight `process()` calls, integer 1…64 (default 16). Results are identical for every depth; see the batching note in the module docstring.
 */

/**
 * Wall-clock phase timings (ms) reported by {@link convertWav}.
 * See the module docstring for exact boundaries.
 *
 * @typedef {object} ConvertWavTimings
 * @property {number} ioMs Input byte materialization (excludes the caller's file read).
 * @property {number} decodeMs WAV decode + downmix + resample.
 * @property {number} initMs Option validation + engine `reset()`.
 * @property {number} convertMs Inference loop (`process()` frames + `finish()` when kept).
 * @property {number} encodeMs Output concatenation + WAV encode.
 * @property {number} totalMs End-to-end inside `convertWav`.
 */

/**
 * Statistics reported by {@link convertWav}.
 *
 * @typedef {object} ConvertWavStats
 * @property {number} inputSampleRate Input rate (Hz), pre-resample.
 * @property {number} inputChannels Input channels (1 or 2).
 * @property {number} inputFormatBits Input bits per sample.
 * @property {number} inputFrames Input sample frames (per channel, pre-resample).
 * @property {number} inputSamples Mono samples fed to the engine (post-resample, pre-pad).
 * @property {number} frames Engine `process()` calls (incl. zero-padded final frame when the input is not frame-aligned).
 * @property {number} outputSamples Output samples encoded (process outputs + finish tail unless dropped).
 * @property {number} outputSeconds `outputSamples / 48000`.
 * @property {number} rtf `convertMs / (outputSeconds × 1000)`; < 1 is faster than real time. No other engine is referenced.
 * @property {boolean} finishTailKept Whether the `finish()` tail was included.
 */

/**
 * Result of {@link convertWav}.
 *
 * @typedef {object} ConvertWavResult
 * @property {Buffer} wav Encoded 48 kHz mono WAV bytes.
 * @property {ConvertWavTimings} timings Phase wall-clock timings (ms).
 * @property {ConvertWavStats} stats Frame/sample counts and RTF.
 */

/**
 * Validate + normalize `convertWav` options.
 *
 * @param {ConvertWavOptions | undefined} options Raw options.
 * @returns {{ outputFormat: "pcm16" | "float32", dropFinishTail: boolean, pipelineDepth: number }} Normalized options.
 * @throws {ChelseaError} INVALID_ARGUMENT on bad values.
 */
function normalizeConvertOptions(options) {
	if (options === undefined || options === null) {
		return {
			outputFormat: "pcm16",
			dropFinishTail: false,
			pipelineDepth: DEFAULT_PIPELINE_DEPTH,
		};
	}
	if (typeof options !== "object") {
		throw invalidArg("convertWav options must be an object");
	}
	const o = /** @type {ConvertWavOptions} */ (options);
	const outputFormat = o.outputFormat ?? "pcm16";
	if (outputFormat !== "pcm16" && outputFormat !== "float32") {
		throw invalidArg(
			`Unsupported WAV output format ${JSON.stringify(o.outputFormat)}: supported output formats are "pcm16" and "float32" (48 kHz mono)`,
		);
	}
	const pipelineDepth = o.pipelineDepth ?? DEFAULT_PIPELINE_DEPTH;
	if (
		!Number.isInteger(pipelineDepth) ||
		pipelineDepth < 1 ||
		pipelineDepth > 64
	) {
		throw invalidArg(
			`convertWav pipelineDepth must be an integer in 1…64 (got ${o.pipelineDepth})`,
		);
	}
	return {
		outputFormat,
		dropFinishTail: o.dropFinishTail ?? false,
		pipelineDepth,
	};
}

/**
 * Structural async-handle contract (same as in lib/stream.cjs).
 *
 * @typedef {object} ChelseaAsyncHandleLike
 * @property {(frame: Float32Array) => Promise<Float32Array>} process Process one 960-sample frame.
 * @property {() => Promise<Float32Array>} finish Drain the tail.
 * @property {() => Promise<void>} reset Clear streaming state.
 */

/**
 * Convert a complete WAV file offline on an async handle: decode →
 * (downmix/resample to 48 kHz mono) → frame pipeline → encode.
 * Accepts `Buffer`/`Uint8Array` bytes — e.g. the result of
 * `await readFile('in.wav')` from `node:fs/promises`; the caller's
 * file IO is outside this API and untouched. No real-time pacing is
 * applied. See the module docstring for supported formats, the
 * length policy, timings, and the batching note.
 *
 * The handle is `reset()` before conversion and left in the finished
 * state afterwards (call `reset()` before reusing it directly, or
 * just call `convertWav` again — it resets itself). On any rejection
 * the handle's streaming state is unspecified; `reset()` before reuse.
 *
 * @param {ChelseaAsyncHandleLike} handle Ready handle (`Chelsea.create()`).
 * @param {Buffer | Uint8Array} inputBytes Complete WAV file bytes.
 * @param {ConvertWavOptions} [options] Conversion options.
 * @returns {Promise<ConvertWavResult>} WAV bytes, phase timings, stats.
 * @throws {ChelseaError} INVALID_ARGUMENT on unsupported input/options;
 *   INVALID_STATE/INTERNAL from the engine. Rejects (never throws sync).
 * @example
 * ```js
 * const fs = require('node:fs/promises');
 * const v = await Chelsea.create('path/to/models', target);
 * try {
 *   const { wav, timings, stats } = await convertWav(v, await fs.readFile('in.wav'));
 *   await fs.writeFile('out.wav', wav);
 *   console.log(`RTF ${stats.rtf.toFixed(3)} (convert ${timings.convertMs.toFixed(1)} ms)`);
 * } finally {
 *   await v.close();
 * }
 * ```
 */
async function convertWav(handle, inputBytes, options) {
	const tAll0 = performance.now();
	assertAsyncHandle(handle, "convertWav");
	const tIo0 = performance.now();
	if (!(inputBytes instanceof Uint8Array)) {
		throw invalidArg(
			`convertWav input must be Buffer/Uint8Array WAV bytes (got ${ctorNameOf(inputBytes)})`,
		);
	}
	// Materialize a Buffer view (no copy for Buffer input) so the
	// timing honestly covers only this step; caller file IO excluded.
	const bytes = Buffer.isBuffer(inputBytes)
		? inputBytes
		: Buffer.from(
				inputBytes.buffer,
				inputBytes.byteOffset,
				inputBytes.byteLength,
			);
	const ioMs = performance.now() - tIo0;

	const tDecode0 = performance.now();
	const decoded = decodeWav(bytes);
	const samples = decoded.samples;
	const decodeMs = performance.now() - tDecode0;

	const tInit0 = performance.now();
	const opts = normalizeConvertOptions(options);
	await handle.reset();
	const initMs = performance.now() - tInit0;

	const tConvert0 = performance.now();
	const frameCount = Math.ceil(samples.length / FRAME_SAMPLES);
	// Zero-padded final frame: samples beyond the input read as 0,
	// exactly like the stream adapters' "pad" policy. For an empty
	// input this issues no process() calls; finish() still drains.
	/** @type {Float32Array[]} */
	const outputs = [];
	const inFlight = new Set();
	/**
	 * Issue one frame and register its result slot.
	 *
	 * @param {number} frameIndex Frame number (0-based).
	 * @returns {Promise<Float32Array>} Engine output for the frame.
	 */
	const issueFrame = (frameIndex) => {
		const start = frameIndex * FRAME_SAMPLES;
		const available = Math.max(
			0,
			Math.min(FRAME_SAMPLES, samples.length - start),
		);
		/** @type {Float32Array} */
		let frame;
		if (available === FRAME_SAMPLES) {
			frame = samples.subarray(start, start + FRAME_SAMPLES);
		} else {
			frame = new Float32Array(FRAME_SAMPLES);
			frame.set(samples.subarray(start, start + available), 0);
		}
		return handle.process(frame);
	};
	for (let f = 0; f < frameCount; f++) {
		const p = issueFrame(f).then((out) => {
			inFlight.delete(p);
			outputs[f] = out;
			return out;
		});
		// Surface failures immediately instead of at drain time; the
		// rejection also propagates through Promise.all below (same tick).
		p.catch(() => {});
		inFlight.add(p);
		if (inFlight.size >= opts.pipelineDepth) {
			await Promise.race(inFlight);
		}
	}
	await Promise.all([...inFlight]);
	/** @type {Float32Array[]} */
	let tailOut = [];
	if (!opts.dropFinishTail) {
		tailOut = [await handle.finish()];
	}
	const convertMs = performance.now() - tConvert0;

	const tEncode0 = performance.now();
	let outputSamples = 0;
	for (const o of outputs) outputSamples += o ? o.length : 0;
	for (const o of tailOut) outputSamples += o ? o.length : 0;
	const concatenated = new Float32Array(outputSamples);
	let writeOff = 0;
	for (const o of outputs) {
		if (o && o.length > 0) {
			concatenated.set(o, writeOff);
			writeOff += o.length;
		}
	}
	for (const o of tailOut) {
		if (o && o.length > 0) {
			concatenated.set(o, writeOff);
			writeOff += o.length;
		}
	}
	const wav = encodeWav(concatenated, { format: opts.outputFormat });
	const encodeMs = performance.now() - tEncode0;

	const totalMs = performance.now() - tAll0;
	const outputSeconds = outputSamples / SAMPLE_RATE;
	return {
		wav,
		timings: { ioMs, decodeMs, initMs, convertMs, encodeMs, totalMs },
		stats: {
			inputSampleRate: decoded.sampleRate,
			inputChannels: decoded.channels,
			inputFormatBits: decoded.bitsPerSample,
			inputFrames: decoded.inputFrames,
			inputSamples: samples.length,
			frames: frameCount,
			outputSamples,
			outputSeconds,
			rtf: outputSeconds > 0 ? convertMs / (outputSeconds * 1000) : 0,
			finishTailKept: !opts.dropFinishTail,
		},
	};
}

module.exports = {
	SAMPLE_RATE,
	MIN_SAMPLE_RATE,
	MAX_SAMPLE_RATE,
	decodeWav,
	encodeWav,
	convertWav,
	normalizeConvertOptions,
};
