"use strict";

/**
 * Model resolution tests (0.1.0 models-v1 distribution).
 *
 * Model-free: explicit-override errors, env precedence, and the
 * staged-development-tree lookup (present only when models/ is staged
 * via scripts/fetch-models.sh; the npm tarball itself ships no ONNX —
 * see test/model-download.test.cjs for cache/download behavior).
 * Native block (default-resolution Skye inference + sustained
 * streaming) runs only when the staged models and addon are present;
 * otherwise it skips loudly.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
	Chelsea,
	ChelseaSync,
	ChelseaError,
	resolveModelsPath,
	getBundledModelsDir,
	loadBuiltinEmbedding,
} = require("../lib/index.cjs");

const REQUIRED = [
	"fbank.onnx",
	"asr.onnx",
	"gtm.onnx",
	"dit.onnx",
	"freev.onnx",
];
const bundledDir = getBundledModelsDir();
const bundledPresent = REQUIRED.every((f) =>
	fs.existsSync(path.join(bundledDir, f)),
);

test("bundled models: explicit missing override fails clearly", () => {
	assert.throws(
		() => resolveModelsPath("/no/such/models-dir"),
		(e) =>
			e instanceof ChelseaError &&
			/Cannot find models directory/.test(e.message) &&
			e.message.includes("/no/such/models-dir"),
	);
});

test("bundled models: CHELSEA_MODELS env is honored, explicit arg wins", () => {
	const prev = process.env.CHELSEA_MODELS;
	try {
		process.env.CHELSEA_MODELS = __dirname; // a real directory
		assert.equal(resolveModelsPath(), path.resolve(__dirname));
		assert.equal(resolveModelsPath(bundledDir), path.resolve(bundledDir));
		process.env.CHELSEA_MODELS = "/no/such/from-env-models";
		assert.throws(() => resolveModelsPath(), /CHELSEA_MODELS/);
		assert.equal(resolveModelsPath(bundledDir), path.resolve(bundledDir));
	} finally {
		if (prev === undefined) delete process.env.CHELSEA_MODELS;
		else process.env.CHELSEA_MODELS = prev;
	}
});

test("bundled models: default resolves to staged models/ when present", () => {
	const prev = process.env.CHELSEA_MODELS;
	try {
		delete process.env.CHELSEA_MODELS;
		if (bundledPresent) {
			assert.equal(resolveModelsPath(), path.resolve(bundledDir));
		} else {
			// No staged tree and downloads disabled: actionable error
			// naming the cache and the recovery paths (never network).
			assert.throws(
				() => resolveModelsPath(null, { downloadModels: false }),
				/not available in the cache[\s\S]*models-v1/,
			);
		}
	} finally {
		if (prev === undefined) delete process.env.CHELSEA_MODELS;
		else process.env.CHELSEA_MODELS = prev;
	}
});

const SKIP_NATIVE =
	!bundledPresent &&
	"bundled models not staged (run bash scripts/fetch-models.sh) to run native bundled inference tests";

test("bundled models: default-resolution Skye inference (sync + async)", {
	skip: SKIP_NATIVE,
}, async () => {
	const skye = loadBuiltinEmbedding("skye").values;
	const s = new ChelseaSync(skye);
	try {
		assert.equal(s.modelsPath, path.resolve(bundledDir));
		const y = s.process(new Float32Array(960));
		assert.ok(y.every(Number.isFinite));
	} finally {
		s.close();
	}
	const v = await Chelsea.create(skye);
	try {
		assert.equal(v.modelsPath, path.resolve(bundledDir));
		const y = await v.process(new Float32Array(960));
		assert.ok(y.every(Number.isFinite));
	} finally {
		await v.close();
	}
});

test("bundled models: sustained streaming stays finite (5 s)", {
	skip: SKIP_NATIVE,
}, async () => {
	const skye = loadBuiltinEmbedding("skye").values;
	const v = await Chelsea.create({ target: skye });
	try {
		let out = 0;
		// Deterministic pseudo-noise frames (bounded LCG), 250 x 20 ms frames.
		let seed = 42;
		const next = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x40000000 - 1;
		};
		for (let f = 0; f < 250; f++) {
			const frame = new Float32Array(960);
			for (let i = 0; i < 960; i++) frame[i] = next() * 0.1;
			const y = await v.process(frame);
			assert.ok(y.every(Number.isFinite), `non-finite output at frame ${f}`);
			out += y.length;
		}
		const tail = await v.finish();
		assert.ok(tail.every(Number.isFinite));
		assert.ok(out > 0, "expected streamed output");
	} finally {
		await v.close();
	}
});
