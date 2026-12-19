"use strict";

/**
 * Embedding catalog/loader tests (phase 7) + built-in catalog tests
 * (phase 9).
 *
 * Model-free custom-catalog tests use synthetic fixtures generated
 * in a temp dir plus a fake registry handle. The phase-9 built-in
 * tests read the seven allowlisted bundled embeddings (the only
 * real voice assets shipped; hashes pinned below from the original
 * public Voracle catalog). Native tests (registerEmbeddingFile /
 * registerBuiltinEmbedding against the real engine) are guarded by
 * CHELSEA_TEST_MODELS, mirroring test/wav.test.cjs. Private assets
 * (Fortune, Beatrice weights) are never read here.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
	Chelsea,
	ChelseaSync,
	ChelseaError,
	ChelseaErrorCode,
	parseEmbeddingCatalog,
	loadEmbeddingFile,
	inspectEmbeddingFile,
	loadEmbeddingCatalog,
	listBuiltinEmbeddings,
	inspectBuiltinEmbedding,
	loadBuiltinEmbedding,
	loadBuiltinCatalog,
	syntheticEmbedding,
} = require("../lib/index.cjs");

/** Phase-9 built-in pins (original public Voracle catalog voices.json). */
const BUILTIN_PINS = {
	skye: "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad",
	sebastien: "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044",
	axel: "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014",
	harper: "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4",
	quinn: "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050",
	justus: "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466",
	solara: "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5",
};
const BUILTIN_IDS = Object.keys(BUILTIN_PINS);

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

// --- Phase 9: built-in catalog (seven allowlisted embeddings) ------------

test("builtins: list has exactly the seven pinned ids in catalog order", () => {
	const list = listBuiltinEmbeddings();
	assert.deepEqual(
		list.map((b) => b.id),
		BUILTIN_IDS,
	);
	for (const b of list) {
		assert.equal(b.file, `${b.id}.f32`, `${b.id} file`);
		assert.equal(b.engine, "meanvc2", `${b.id} engine`);
		assert.equal(b.dim, 256, `${b.id} dim`);
		assert.equal(b.bytes, 1024, `${b.id} bytes`);
		assert.equal(b.sha256, BUILTIN_PINS[b.id], `${b.id} sha256 pin`);
		assert.match(b.license ?? "", /owner/, `${b.id} license note`);
		assert.match(b.source ?? "", /Voracle/, `${b.id} source note`);
	}
});

test("builtins: load/inspect give finite values hashing to the pins", () => {
	for (const id of BUILTIN_IDS) {
		const info = inspectBuiltinEmbedding(id);
		assert.deepEqual(info, {
			id,
			dim: 256,
			bytes: 1024,
			sha256: BUILTIN_PINS[id],
		});
		const loaded = loadBuiltinEmbedding(id);
		assert.equal(loaded.values.length, 256, `${id} values length`);
		for (let i = 0; i < loaded.values.length; i++) {
			if (!Number.isFinite(loaded.values[i]))
				assert.fail(`${id}: non-finite value at ${i}`);
		}
		const sha = crypto
			.createHash("sha256")
			.update(
				Buffer.from(
					loaded.values.buffer,
					loaded.values.byteOffset,
					loaded.values.byteLength,
				),
			)
			.digest("hex");
		assert.equal(sha, BUILTIN_PINS[id], `${id} values hash to pin`);
	}
});

test("builtins: unknown/excluded ids rejected (NOT_FOUND), empty invalid", () => {
	for (const bad of ["fortune", "flamingo", "beatrice", "jessica"]) {
		assert.throws(
			() => loadBuiltinEmbedding(bad),
			(e) => e instanceof ChelseaError && e.code === ChelseaErrorCode.NOT_FOUND,
			`${bad} rejected`,
		);
	}
	assertInvalidArg(() => loadBuiltinEmbedding(""), "empty id rejected");
	assertInvalidArg(() => inspectBuiltinEmbedding(""), "empty inspect rejected");
});

test("builtins: loadBuiltinCatalog registers all seven (fake handle)", async () => {
	const fake = new FakeHandle();
	const summary = await loadBuiltinCatalog(fake);
	assert.deepEqual(summary.ids, BUILTIN_IDS);
	for (const id of BUILTIN_IDS) {
		assertExactFloats(
			fake.registered.get(id),
			loadBuiltinEmbedding(id).values,
			`builtin ${id}`,
		);
	}
	const fake2 = new FakeHandle();
	await loadBuiltinCatalog(fake2);
	await assert.rejects(
		loadBuiltinCatalog(fake2),
		(e) =>
			e instanceof ChelseaError && e.code === ChelseaErrorCode.ALREADY_EXISTS,
		"duplicate builtin catalog rejected",
	);
});

test(
	"native builtins: register/get/select/process each of the seven",
	OPTS_NATIVE,
	async () => {
		if (SKIP_NATIVE) return;
		const sync = new ChelseaSync(MODELS, syntheticEmbedding());
		try {
			for (const id of BUILTIN_IDS) {
				await sync.registerBuiltinEmbedding(id);
				assert.equal(await sync.embeddingExists(id), true, `${id} exists`);
				assertExactFloats(
					await sync.getEmbedding(id),
					loadBuiltinEmbedding(id).values,
					`native builtin ${id}`,
				);
				await sync.selectEmbedding(id);
				const out = sync.process(new Float32Array(960));
				for (let i = 0; i < out.length; i++) {
					if (!Number.isFinite(out[i]))
						assert.fail(`${id}: non-finite output at ${i}`);
				}
			}
			assert.equal(await sync.embeddingCount(), 7);
			await assert.rejects(
				async () => sync.registerBuiltinEmbedding("skye"),
				(e) =>
					e instanceof ChelseaError &&
					e.code === ChelseaErrorCode.ALREADY_EXISTS,
				"duplicate builtin rejected",
			);
			await assert.rejects(
				async () => sync.registerBuiltinEmbedding("fortune"),
				(e) =>
					e instanceof ChelseaError && e.code === ChelseaErrorCode.NOT_FOUND,
				"unknown builtin rejected natively",
			);
			assert.equal(await sync.embeddingExists("fortune"), false);
		} finally {
			sync.close();
		}
		// Async handle + whole-catalog registration.
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const summary = await loadBuiltinCatalog(v);
			assert.deepEqual(summary.ids, BUILTIN_IDS);
			assert.equal(await v.embeddingCount(), 7);
			await v.selectEmbedding("solara");
			const out = await v.process(new Float32Array(960));
			for (let i = 0; i < out.length; i++) {
				if (!Number.isFinite(out[i]))
					assert.fail(`async solara: non-finite output at ${i}`);
			}
		} finally {
			await v.close();
		}
	},
);
