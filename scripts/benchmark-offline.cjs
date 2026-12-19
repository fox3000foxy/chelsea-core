"use strict";

/**
 * Offline-throughput benchmark for chelsea-core (phase 5).
 *
 * Measures wall-clock time per phase — separately from engine init and
 * from file IO — for:
 *
 *   1. `convertWav` (offline WAV path, pipelineDepth 1 and 16)
 *   2. the direct async frame API (`process()` awaited sequentially)
 *   3. the direct sync frame API (`ChelseaSync.process()`)
 *
 * RTF = convert wall time / audio duration (output seconds for
 * convertWav; input seconds for the frame APIs, which have no output
 * duration until finish() — documented per row). No pacing is applied
 * anywhere. Results are compared across paths for equality on the
 * frame-API pair (async sequential vs sync) and convertWav-depth
 * parity, but RTF numbers are reported as measurements only — they
 * make no promise relative to any other engine (in particular not
 * Beatrice).
 *
 * Usage:
 *   CHELSEA_TEST_MODELS=/path/to/models node scripts/benchmark-offline.cjs [--seconds N] [--wav PATH] [--label TEXT]
 *
 * Without a models directory (env CHELSEA_TEST_MODELS or --models)
 * the script exits 2 with instructions; native inference is never
 * silently skipped. Input audio: --wav PATH (any supported WAV,
 * decoded by convertWav's own contract) or `--seconds N` of synthetic
 * deterministic noise generated in memory (IO-excluded by construction).
 * Timings printed are medians of 3 runs (min in parentheses).
 */

const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const {
	Chelsea,
	ChelseaSync,
	convertWav,
	encodeWav,
	syntheticEmbedding,
	FRAME_SAMPLES,
} = require("../lib/index.cjs");

/** @type {{ models: string | null, seconds: number, wav: string | null, label: string }} */
const args = { models: null, seconds: 10, wav: null, label: "benchmark" };
for (let i = 2; i < process.argv.length; i++) {
	const a = process.argv[i];
	if (a === "--models") args.models = process.argv[++i] ?? null;
	else if (a === "--seconds") args.seconds = Number(process.argv[++i]);
	else if (a === "--wav") args.wav = process.argv[++i] ?? null;
	else if (a === "--label") args.label = process.argv[++i] ?? "benchmark";
}
const MODELS = args.models || process.env.CHELSEA_TEST_MODELS || null;

/**
 * Median of a list of numbers.
 *
 * @param {number[]} values Samples.
 * @returns {number} Median.
 */
function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Deterministic pseudo-random mono noise (LCG) at 48 kHz.
 *
 * @param {number} seconds Duration.
 * @returns {Float32Array} Samples.
 */
function syntheticNoise(seconds) {
	const n = Math.round(seconds * 48000);
	const x = new Float32Array(n);
	let s = 1234567;
	for (let i = 0; i < n; i++) {
		s = (s * 1103515245 + 12345) & 0x7fffffff;
		x[i] = (s / 1073741824 - 1) * 0.05;
	}
	return x;
}

/**
 * Run `fn` `runs` times, return { median, min } wall ms.
 *
 * @template T
 * @param {() => Promise<T>} fn Timed async body.
 * @param {number} runs Repetitions.
 * @returns {Promise<{ median: number, min: number, value: T }>} Summary + last value.
 */
async function bench(fn, runs = 3) {
	/** @type {number[]} */
	const times = [];
	/** @type {T} */
	let value = /** @type {T} */ (/** @type {unknown} */ (undefined));
	for (let i = 0; i < runs; i++) {
		const t0 = performance.now();
		value = await fn();
		times.push(performance.now() - t0);
	}
	return { median: median(times), min: Math.min(...times), value };
}

(async () => {
	if (!MODELS || !fs.existsSync(MODELS)) {
		console.error(
			"benchmark-offline: no models directory. Set CHELSEA_TEST_MODELS or pass --models DIR (native inference is required; nothing was benchmarked).",
		);
		process.exit(2);
	}
	console.log(`chelsea-core offline benchmark (${args.label})`);
	console.log(`models: ${MODELS}`);

	// --- Input preparation (IO measured separately, excluded from RTF) ---
	/** @type {Buffer} */
	let inputWav;
	// Input duration (s), assigned from the decode below before use.
	/** @type {number} */
	let inputSeconds;
	const tIo0 = performance.now();
	if (args.wav) {
		inputWav = fs.readFileSync(path.resolve(args.wav));
	} else {
		inputWav = encodeWav(syntheticNoise(args.seconds));
	}
	const ioMs = performance.now() - tIo0;
	console.log(
		`input: ${args.wav ? path.resolve(args.wav) : `${args.seconds}s synthetic noise`} (${inputWav.length} bytes, prepared in ${ioMs.toFixed(1)} ms — excluded from RTF)`,
	);

	// --- Init (measured separately, excluded from RTF) ---
	const target = syntheticEmbedding();
	const tInit0 = performance.now();
	const asyncHandle = await Chelsea.create(MODELS, target);
	const initAsyncMs = performance.now() - tInit0;
	const tInit1 = performance.now();
	const syncHandle = new ChelseaSync(MODELS, target);
	const initSyncMs = performance.now() - tInit1;
	console.log(
		`init (excluded from RTF): async create ${initAsyncMs.toFixed(1)} ms, sync create ${initSyncMs.toFixed(1)} ms`,
	);

	try {
		// Frame-API baselines on the decoded input samples.
		const { decodeWav } = require("../lib/wav.cjs");
		const decoded = decodeWav(inputWav);
		const samples = decoded.samples;
		inputSeconds = samples.length / 48000;
		const frameCount = Math.ceil(samples.length / FRAME_SAMPLES);
		/**
		 * Fetch frame f zero-padded like convertWav does.
		 *
		 * @param {number} f Frame index.
		 * @returns {Float32Array} 960-sample frame.
		 */
		const frameAt = (f) => {
			const start = f * FRAME_SAMPLES;
			const avail = Math.max(
				0,
				Math.min(FRAME_SAMPLES, samples.length - start),
			);
			if (avail === FRAME_SAMPLES)
				return samples.subarray(start, start + FRAME_SAMPLES);
			const fr = new Float32Array(FRAME_SAMPLES);
			fr.set(samples.subarray(start, start + avail), 0);
			return fr;
		};

		// 1a. convertWav, strict sequential (depth 1).
		const conv1 = await bench(async () => {
			const r = await convertWav(asyncHandle, inputWav, { pipelineDepth: 1 });
			return r;
		});
		const conv1Stats = conv1.value.stats;
		// 1b. convertWav, bounded issue-ahead (depth 16, default).
		const conv16 = await bench(async () => {
			const r = await convertWav(asyncHandle, inputWav, { pipelineDepth: 16 });
			return r;
		});
		// Depth parity: identical output samples (see lib/wav.cjs batching note).
		const identical =
			conv1.value.wav.equals(conv16.value.wav) &&
			conv1Stats.outputSamples === conv16.value.stats.outputSamples;
		if (!identical) {
			console.error(
				"WARNING: convertWav depth 1 vs 16 outputs differ (should be identical)",
			);
		}

		// 2. Async frame API, strictly sequential awaits.
		const seq = await bench(async () => {
			await asyncHandle.reset();
			let out = 0;
			for (let f = 0; f < frameCount; f++) {
				const y = await asyncHandle.process(frameAt(f));
				out += y.length;
			}
			out += (await asyncHandle.finish()).length;
			return out;
		});
		// 3. Sync frame API.
		const syncRes = await bench(async () => {
			syncHandle.reset();
			let out = 0;
			for (let f = 0; f < frameCount; f++) {
				out += syncHandle.process(frameAt(f)).length;
			}
			out += syncHandle.finish().length;
			return out;
		});
		const frameParity =
			seq.value === syncRes.value && seq.value === conv1Stats.outputSamples;
		if (!frameParity) {
			console.error(
				`WARNING: output sample counts differ across paths (convertWav=${conv1Stats.outputSamples}, async seq=${seq.value}, sync=${syncRes.value})`,
			);
		}

		const outSec = conv1Stats.outputSeconds;
		/**
		 * @param {number} ms Wall ms.
		 * @param {number} seconds Audio seconds for RTF.
		 * @returns {string} Formatted row fragment.
		 */
		const fmt = (ms, seconds) =>
			`${ms.toFixed(1)} ms wall, RTF ${(ms / (seconds * 1000)).toFixed(3)}`;

		console.log("");
		console.log(
			`audio: input ${inputSeconds.toFixed(2)} s → output ${outSec.toFixed(2)} s (${conv1Stats.outputSamples} samples), ${frameCount} frames + finish tail`,
		);
		console.log(
			"medians of 3 runs (min in parentheses); init and IO excluded:",
		);
		console.log(
			`  convertWav depth 1 : ${fmt(conv1.median, outSec)} (min ${conv1.min.toFixed(1)} ms)  [decode ${conv1.value.timings.decodeMs.toFixed(1)} ms, encode ${conv1.value.timings.encodeMs.toFixed(1)} ms reported separately]`,
		);
		console.log(
			`  convertWav depth 16: ${fmt(conv16.median, outSec)} (min ${conv16.min.toFixed(1)} ms)  [batching: ${identical ? "outputs identical to depth 1" : "OUTPUTS DIFFER"}]`,
		);
		console.log(
			`  frame API async seq: ${fmt(seq.median, inputSeconds)} (min ${seq.min.toFixed(1)} ms)  [RTF vs input seconds]`,
		);
		console.log(
			`  frame API sync     : ${fmt(syncRes.median, inputSeconds)} (min ${syncRes.min.toFixed(1)} ms)  [RTF vs input seconds; blocks the event loop]`,
		);
		console.log(
			`  frame-API overhead (async seq − sync): ${(seq.median - syncRes.median).toFixed(1)} ms (${frameCount ? ((seq.median / syncRes.median - 1) * 100).toFixed(1) : "n/a"}%)`,
		);
		console.log(
			`  output sample-count parity across paths: ${frameParity ? "OK" : "MISMATCH (see warning above)"}`,
		);
		console.log(
			"note: RTF here is a local measurement only; no speed is promised relative to any other engine.",
		);
	} finally {
		syncHandle.close();
		await asyncHandle.close();
	}
})().catch((e) => {
	console.error("benchmark-offline FAILED:", e);
	process.exit(1);
});
