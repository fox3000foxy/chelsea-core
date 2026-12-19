"use strict";

/**
 * Embedding catalog/loader tests (phase 7).
 *
 * Model-free tests use synthetic fixtures generated in a temp dir
 * (never a real voice embedding) plus a fake registry handle.
 * Native tests (registerEmbeddingFile against the real engine) are
 * guarded by CHELSEA_TEST_MODELS, mirroring test/wav.test.cjs.
 * No bundled/private assets are read here; public CI stays synthetic.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
	ChelseaSync,
	ChelseaError,
	ChelseaErrorCode,
	parseEmbeddingCatalog,
	loadEmbeddingFile,
	inspectEmbeddingFile,
	loadEmbeddingCatalog,
	syntheticEmbedding,
} = require("../lib/index.cjs");

const MODELS = process.env.CHELSEA_TEST_MODELS;
const SKIP_NATIVE =
	!(MODELS && fs.existsSync(MODELS)) &&
	"set CHELSEA_TEST_MODELS to a models directory to run native embedding tests";
const OPTS_NATIVE = { skip: SKIP_NATIVE };

/**
 * Exact Float32Array equality with bounded diagnostics (first
 * mismatch only — never a whole-array assert diff, see phase 5).
 *
 * @param {Float32Array} actual Actual values.
 * @param {Float32Array} expected Expected values.
 * @param {string} label Short label.
 * @returns {void}
 */
function assertExactFloats(actual, expected, label) {
	assert.equal(actual.length, expected.length, `${label}: length`);
	for (let i = 0; i < actual.length; i++) {
		if (!Object.is(actual[i], expected[i])) {
			assert.fail(
				`${label}: first mismatch at index ${i} (actual ${actual[i]}, expected ${expected[i]})`,
			);
		}
	}
}

/**
 * Deterministic synthetic embedding values (same formula as the
 * C++/Kotlin host tests; JS double math rounded to float32).
 *
 * @returns {Float32Array} 256 finite values.
 */
function syntheticValues() {
	const v = new Float32Array(256);
	for (let i = 0; i < 256; i++) v[i] = i * 0.001 - 0.128;
	return v;
}

/**
 * Write synthetic `.f32` + `.npy` fixtures into a fresh temp dir.
 *
 * @returns {{ dir: string, values: Float32Array, f32Path: string, npyPath: string }}
 */
function writeFixtures() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chelsea-embeddings-"));
	const values = syntheticValues();
	const f32Path = path.join(dir, "synthetic.f32");
	fs.writeFileSync(
		f32Path,
		Buffer.from(values.buffer, values.byteOffset, values.byteLength),
	);
	const npyPath = path.join(dir, "synthetic.npy");
	let header = "{'descr': '<f4', 'fortran_order': False, 'shape': (256,), }";
	while ((header.length + 10) % 64 !== 0) header += " ";
	header += "\n";
	const prefix = Buffer.alloc(10);
	prefix[0] = 0x93;
	prefix.write("NUMPY", 1, "latin1");
	prefix[6] = 1;
	prefix.writeUInt16LE(Buffer.byteLength(header, "latin1"), 8);
	fs.writeFileSync(
		npyPath,
		Buffer.concat([
			prefix,
			Buffer.from(header, "latin1"),
			Buffer.from(values.buffer, values.byteOffset, values.byteLength),
		]),
	);
	return { dir, values, f32Path, npyPath };
}

/**
 * Fake handle exposing only registerEmbedding (pure-loader path),
 * with real registry duplicate semantics.
 */
class FakeHandle {
	constructor() {
		/** @type {Map<string, Float32Array>} */
		this.registered = new Map();
	}
	/**
	 * @param {string} name Registry name.
	 * @param {Float32Array} values Embedding values.
	 * @param {boolean} [overwrite] Replace when true.
	 * @returns {void}
	 */
	registerEmbedding(name, values, overwrite = false) {
		if (this.registered.has(name) && !overwrite) {
			throw new ChelseaError(
				ChelseaErrorCode.ALREADY_EXISTS,
				`Embedding already registered: ${name}`,
			);
		}
		/** @type {Map<string, Float32Array>} */
		(this).registered.set(name, values);
	}
}

/**
 * Assert `fn` throws ChelseaError INVALID_ARGUMENT.
 *
 * @param {() => unknown} fn Operation expected to fail.
 * @param {string} label Short label.
 * @returns {void}
 */
function assertInvalidArg(fn, label) {
	assert.throws(
		fn,
		(e) =>
			e instanceof ChelseaError && e.code === ChelseaErrorCode.INVALID_ARGUMENT,
		label,
	);
}

test("pure load: .f32 and .npy fixtures agree exactly, sha matches crypto", () => {
	const { values, f32Path, npyPath } = writeFixtures();
	const fromF32 = loadEmbeddingFile(f32Path);
	const fromNpy = loadEmbeddingFile(npyPath);
	assertExactFloats(fromF32.values, values, "f32 values");
	assertExactFloats(fromNpy.values, values, "npy values");
	const expectedSha = crypto
		.createHash("sha256")
		.update(fs.readFileSync(f32Path))
		.digest("hex");
	assert.equal(fromF32.sha256, expectedSha);
	assert.deepEqual(inspectEmbeddingFile(f32Path), {
		dim: 256,
		bytes: 1024,
		sha256: expectedSha,
	});
});

test("pure load rejects NaN, wrong dim, bad extension, missing file", () => {
	const { dir, values } = writeFixtures();
	const nan = new Float32Array(values);
	nan[3] = Number.NaN;
	const nanPath = path.join(dir, "nan.f32");
	fs.writeFileSync(nanPath, Buffer.from(nan.buffer));
	assertInvalidArg(() => loadEmbeddingFile(nanPath), "NaN rejected");
	const shortPath = path.join(dir, "short.f32");
	fs.writeFileSync(shortPath, Buffer.alloc(255 * 4));
	assertInvalidArg(() => loadEmbeddingFile(shortPath), "wrong dim rejected");
	const binPath = path.join(dir, "x.bin");
	fs.writeFileSync(binPath, Buffer.from(values.buffer));
	assertInvalidArg(() => loadEmbeddingFile(binPath), ".bin rejected");
	assertInvalidArg(
		() => loadEmbeddingFile(path.join(dir, "missing.f32")),
		"missing rejected",
	);
});

test("catalog parse rejects beatrice engine, traversal, dup ids, bad sha/dim", () => {
	const base = {
		id: "synthetic",
		file: "synthetic.f32",
		engine: "meanvc2",
		dim: 256,
	};
	/**
	 * @param {object} entry Entry override.
	 * @returns {object} Manifest object.
	 */
	const manifest = (entry) => ({
		schema_version: 1,
		embeddings: [entry],
	});
	assertInvalidArg(
		() =>
			parseEmbeddingCatalog(manifest({ ...base, engine: "beatrice" }), "/tmp"),
		"beatrice engine rejected",
	);
	assertInvalidArg(
		() =>
			parseEmbeddingCatalog(
				manifest({ ...base, file: "../secret.f32" }),
				"/tmp",
			),
		"traversal file rejected",
	);
	assertInvalidArg(
		() => parseEmbeddingCatalog(manifest({ ...base, sha256: "ZZZ" }), "/tmp"),
		"bad sha shape rejected",
	);
	assertInvalidArg(
		() => parseEmbeddingCatalog(manifest({ ...base, dim: 128 }), "/tmp"),
		"wrong dim rejected",
	);
	assertInvalidArg(
		() =>
			parseEmbeddingCatalog(
				{
					schema_version: 1,
					embeddings: [base, base],
				},
				"/tmp",
			),
		"duplicate id rejected",
	);
	assertInvalidArg(
		() =>
			parseEmbeddingCatalog({ schema_version: 2, embeddings: [base] }, "/tmp"),
		"schema_version rejected",
	);
});

test("catalog load registers all entries via registerEmbedding (fake handle)", async () => {
	const { dir, values } = writeFixtures();
	const sha = inspectEmbeddingFile(path.join(dir, "synthetic.f32")).sha256;
	fs.writeFileSync(
		path.join(dir, "catalog.json"),
		JSON.stringify({
			schema_version: 1,
			embeddings: [
				{
					id: "synthetic",
					file: "synthetic.f32",
					engine: "meanvc2",
					dim: 256,
					sha256: sha,
					license: "synthetic test fixture",
				},
				{
					id: "synthetic-npy",
					file: "synthetic.npy",
					engine: "meanvc2",
					dim: 256,
				},
			],
		}),
	);
	const fake = new FakeHandle();
	const summary = await loadEmbeddingCatalog(
		fake,
		path.join(dir, "catalog.json"),
	);
	assert.deepEqual(summary.ids, ["synthetic", "synthetic-npy"]);
	assert.equal(summary.entries[0].sha256, sha);
	assert.equal(summary.entries[0].license, "synthetic test fixture");
	assertExactFloats(fake.registered.get("synthetic"), values, "catalog f32");
	assertExactFloats(
		fake.registered.get("synthetic-npy"),
		values,
		"catalog npy",
	);
});

test("catalog load validates everything before registering anything", async () => {
	const { dir } = writeFixtures();
	fs.writeFileSync(
		path.join(dir, "catalog.json"),
		JSON.stringify({
			schema_version: 1,
			embeddings: [
				{
					id: "good",
					file: "synthetic.f32",
					engine: "meanvc2",
					dim: 256,
				},
				{
					id: "bad",
					file: "synthetic.f32",
					engine: "meanvc2",
					dim: 256,
					sha256: "0".repeat(64),
				},
			],
		}),
	);
	const fake = new FakeHandle();
	await assert.rejects(
		loadEmbeddingCatalog(fake, path.join(dir, "catalog.json")),
		(e) =>
			e instanceof ChelseaError && e.code === ChelseaErrorCode.INVALID_ARGUMENT,
	);
	assert.equal(fake.registered.size, 0, "nothing registered on failure");
	await assert.rejects(
		loadEmbeddingCatalog(new FakeHandle(), path.join(dir, "catalog.json"), {
			requireSha256: true,
		}),
		(e) => e instanceof ChelseaError,
		"requireSha256 rejects unpinned entry",
	);
});

test(
	"native: registerEmbeddingFile + catalog against the real engine",
	OPTS_NATIVE,
	async () => {
		if (SKIP_NATIVE) return;
		const { dir, values, f32Path } = writeFixtures();
		const sha = inspectEmbeddingFile(f32Path).sha256;
		const sync = new ChelseaSync(MODELS, syntheticEmbedding());
		try {
			await sync.registerEmbeddingFile("synthetic", f32Path, { sha256: sha });
			assert.equal(await sync.embeddingExists("synthetic"), true);
			assertExactFloats(
				await sync.getEmbedding("synthetic"),
				values,
				"native registered values",
			);
			await assert.rejects(
				async () =>
					sync.registerEmbeddingFile("synthetic", f32Path, { sha256: sha }),
				(e) =>
					e instanceof ChelseaError &&
					e.code === ChelseaErrorCode.ALREADY_EXISTS,
				"duplicate file registration rejected",
			);
			await assert.rejects(
				async () =>
					sync.registerEmbeddingFile("bad-pin", f32Path, {
						sha256: "0".repeat(64),
					}),
				(e) =>
					e instanceof ChelseaError &&
					e.code === ChelseaErrorCode.INVALID_ARGUMENT,
				"bad sha pin rejected natively",
			);
			assert.equal(await sync.embeddingExists("bad-pin"), false);
			// Catalog load (native file path) + select + one finite frame.
			fs.writeFileSync(
				path.join(dir, "catalog.json"),
				JSON.stringify({
					schema_version: 1,
					embeddings: [
						{
							id: "synthetic",
							file: "synthetic.f32",
							engine: "meanvc2",
							dim: 256,
							sha256: sha,
						},
					],
				}),
			);
			const summary = await loadEmbeddingCatalog(
				sync,
				path.join(dir, "catalog.json"),
				{ overwrite: true },
			);
			assert.deepEqual(summary.ids, ["synthetic"]);
			await sync.selectEmbedding("synthetic");
			const out = sync.process(new Float32Array(960));
			for (let i = 0; i < out.length; i++) {
				if (!Number.isFinite(out[i])) assert.fail(`non-finite output at ${i}`);
			}
		} finally {
			sync.close();
		}
	},
);
