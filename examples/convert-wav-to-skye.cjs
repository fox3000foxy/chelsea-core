"use strict";

/**
 * Example: convert a WAV file to a target voice with
 * chelsea-core's offline `convertWav`.
 *
 *   --models DIR       Optional explicit models directory override
 *                      (fbank/asr/gtm/dit/freev .onnx files you have the
 *                      rights to use). Omit to use the staged models/
 *                      tree when present, else the verified cache
 *                      (first-use download, see models/LICENSES.md).
 *   --builtin ID       One of the seven bundled built-in embeddings
 *                      (phase 9: skye, sebastien, axel, harper, quinn,
 *                      justus, solara — see docs/embeddings.md).
 *   --embedding FILE   Or a user-supplied embedding: a .npy file
 *                      (float32, shape (256,)) or a raw little-endian
 *                      float32 file of exactly 256 values. A private or
 *                      unreviewed Flamingo pack must never be bundled
 *                      or passed off here; supply only an embedding you
 *                      are authorized to use.
 *   --input FILE.wav   Source WAV (any supported format/rate; see
 *                      lib/wav.cjs — e.g. a properly licensed public
 *                      corpus sample such as LibriSpeech, CC BY 4.0)
 *   --out FILE.wav     Destination WAV (48 kHz mono, pcm16 by default)
 *
 * If neither --builtin nor --embedding is given, the example falls
 * back to the package's deterministic SYNTHETIC test embedding and
 * labels the run loudly: the output is a mechanics test, NOT a real
 * voice. (Phase 7 located a legitimate LOCAL MeanVC2 Skye fixture —
 * the public Voracle v1.0.1 APK extraction, hash-pinned in the public
 * catalogs; phase 9 ships that same pinned set as built-ins with
 * owner-confirmed redistribution permission — see
 * docs/embeddings.md. Note the unrelated Beatrice "skye" voice (a
 * speaker index in the Beatrice/Flamingo pack) is a different
 * embedding space and must never be passed off as this MeanVC2
 * embedding.)
 *
 * Usage:
 *   node examples/convert-wav-to-skye.cjs \
 *     --models /path/to/models \
 *     --embedding /path/to/skye.npy \
 *     --input /path/to/sample.wav \
 *     --out /path/to/out-skye.wav
 *
 * The last step of a real run prints per-phase timings and RTF
 * (convert wall time only; init and file IO excluded). Output length
 * is engine-native (lookahead + drain tail), not equal to input
 * length — see lib/wav.cjs, "Length policy".
 */

const fs = require("node:fs/promises");
const path = require("node:path");
const {
	Chelsea,
	convertWav,
	loadBuiltinEmbedding,
	syntheticEmbedding,
} = require("../lib/index.cjs");

/**
 * Parse CLI flags of the form `--name value`.
 *
 * @param {string[]} argv Process argv (from index 2).
 * @returns {Record<string, string>} Flag map.
 */
function parseFlags(argv) {
	/** @type {Record<string, string>} */
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (
			a?.startsWith("--") &&
			argv[i + 1] &&
			!String(argv[i + 1]).startsWith("--")
		) {
			flags[a.slice(2)] = String(argv[++i]);
		}
	}
	return flags;
}

/**
 * Load a user-supplied embedding file (.npy float32 (256,) or raw f32le).
 *
 * @param {string} file Path to the embedding file.
 * @returns {Promise<Float32Array>} Embedding values (length validated by caller).
 * @throws {Error} On unreadable/unsupported file shape.
 */
async function loadEmbeddingFile(file) {
	const bytes = await fs.readFile(file);
	// .npy magic is 0x93 followed by "NUMPY" (6 bytes total).
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x93 &&
		bytes.subarray(1, 6).toString("latin1") === "NUMPY"
	) {
		// Minimal .npy v1/v2 reader for a 1-D float32 array — enough for
		// the documented (256,) shape without a numpy dependency.
		const major = bytes[6] || 0;
		const headerLen =
			major >= 2 ? bytes.readUInt32LE(8) : bytes.readUInt16LE(8);
		const headerStart = major >= 2 ? 12 : 10;
		const header = bytes
			.subarray(headerStart, headerStart + headerLen)
			.toString("latin1");
		if (
			!/'<f4'/.test(header) &&
			!/"<f4"/.test(header) &&
			!/float32/.test(header)
		) {
			throw new Error(
				`embedding .npy at ${file} is not little-endian float32 (header: ${header.trim().slice(0, 120)})`,
			);
		}
		const data = bytes.subarray(headerStart + headerLen);
		if (data.length % 4 !== 0) {
			throw new Error(
				`embedding .npy data at ${file} is not a multiple of 4 bytes`,
			);
		}
		const out = new Float32Array(data.length / 4);
		for (let i = 0; i < out.length; i++) out[i] = data.readFloatLE(i * 4);
		return out;
	}
	// Raw float32le.
	if (bytes.length % 4 !== 0) {
		throw new Error(
			`embedding file ${file} (${bytes.length} bytes) is neither .npy nor raw f32le (multiple of 4)`,
		);
	}
	const out = new Float32Array(bytes.length / 4);
	for (let i = 0; i < out.length; i++) out[i] = bytes.readFloatLE(i * 4);
	return out;
}

(async () => {
	const flags = parseFlags(process.argv.slice(2));
	const models = flags.models;
	const input = flags.input;
	const out = flags.out;
	if (!input || !out) {
		console.error(
			"usage: node examples/convert-wav-to-skye.cjs [--models DIR] --input FILE.wav --out FILE.wav [--builtin ID | --embedding FILE]",
		);
		process.exit(2);
	}
	if (flags.builtin && flags.embedding) {
		console.error("error: pass only one of --builtin or --embedding");
		process.exit(2);
	}

	/** @type {Float32Array} */
	let target;
	let synthetic = false;
	/** @type {string} */
	let label = "USER TARGET";
	if (flags.builtin) {
		const builtin = loadBuiltinEmbedding(flags.builtin);
		target = builtin.values;
		label = `BUILTIN ${builtin.id.toUpperCase()}`;
		console.log(
			`embedding: built-in ${builtin.id} (${target.length} values, sha256 ${builtin.sha256.slice(0, 12)}…)`,
		);
	} else if (flags.embedding) {
		target = await loadEmbeddingFile(path.resolve(flags.embedding));
		console.log(
			`embedding: ${path.resolve(flags.embedding)} (${target.length} values, user-supplied)`,
		);
	} else {
		synthetic = true;
		label = "SYNTHETIC TEST";
		target = syntheticEmbedding();
		console.log(
			"WARNING: no --builtin/--embedding supplied — using the SYNTHETIC TEST embedding. This output is a mechanics test, NOT a real voice.",
		);
	}

	// Chelsea.create validates the target dimension/finiteness against
	// the addon (INVALID_ARGUMENT naming the expected length). Without
	// --models the bundled models resolve by default; an explicit
	// --models (or $CHELSEA_MODELS) overrides and must exist.
	const v = models
		? await Chelsea.create(path.resolve(models), target)
		: await Chelsea.create(target);
	if (!models) console.log(`models: ${v.modelsPath}`);
	try {
		const tIo0 = performance.now();
		const inputBytes = await fs.readFile(path.resolve(input));
		const ioReadMs = performance.now() - tIo0;
		const result = await convertWav(v, inputBytes);
		const tIo1 = performance.now();
		await fs.writeFile(path.resolve(out), result.wav);
		const ioWriteMs = performance.now() - tIo1;
		const { stats, timings } = result;
		console.log(
			`${label} conversion: ${stats.inputFrames} frames @ ${stats.inputSampleRate} Hz (${stats.inputChannels} ch) → ${stats.outputSeconds.toFixed(2)} s out (${stats.outputSamples} samples), ${stats.frames} engine frames, tail ${stats.finishTailKept ? "kept" : "dropped"}`,
		);
		console.log(
			`timings: read ${ioReadMs.toFixed(1)} ms, decode ${timings.decodeMs.toFixed(1)} ms, init(reset) ${timings.initMs.toFixed(1)} ms, convert ${timings.convertMs.toFixed(1)} ms, encode ${timings.encodeMs.toFixed(1)} ms, write ${ioWriteMs.toFixed(1)} ms`,
		);
		console.log(
			`RTF ${stats.rtf.toFixed(3)} (convert wall time / output duration; init and file IO excluded${synthetic ? "; SYNTHETIC embedding — not a Skye quality result" : ""})`,
		);
		console.log(`wrote ${path.resolve(out)} (${result.wav.length} bytes)`);
	} finally {
		await v.close();
	}
})().catch((e) => {
	console.error(
		"convert-wav-to-skye FAILED:",
		e instanceof Error ? e.message : e,
	);
	process.exit(1);
});
