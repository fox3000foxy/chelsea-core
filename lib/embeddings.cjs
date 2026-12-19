"use strict";

/**
 * Optional embedding catalog/loader (phase 7) — pure JavaScript layer.
 * Phase 9 adds the seven allowlisted built-in embeddings (see the
 * "Built-in catalog" section at the bottom of this file); custom
 * catalogs below reference user-supplied embedding FILES on disk.
 * A catalog is a small JSON manifest:
 *
 * ```json
 * {
 *   "schema_version": 1,
 *   "embeddings": [
 *     {
 *       "id": "my-voice",
 *       "file": "voices/my-voice.f32",
 *       "engine": "meanvc2",
 *       "dim": 256,
 *       "sha256": "<64 lowercase hex chars>",
 *       "license": "rights note recorded by the catalog author",
 *       "source": "provenance note recorded by the catalog author"
 *     }
 *   ]
 * }
 * ```
 *
 * File formats (identical in the C++ core loader, `lib/embeddings.cjs`,
 * the Python `chelsea_core.embeddings` module and the Kotlin
 * `EmbeddingCatalog`): raw little-endian float32 (`.f32`, exactly
 * `dim * 4` bytes) or NumPy `.npy` v1/v2 with descr `<f4`,
 * `fortran_order` False and shape `(dim,)` or `(1, dim)`. Files are
 * capped at 1 MiB; every value must be finite.
 *
 * Validation (all entries are validated, including file hashes,
 * BEFORE anything is registered):
 * - `schema_version` must be 1; 1..1024 entries; unique ids.
 * - `id`: `[a-z0-9][a-z0-9._-]{0,63}`, no `..`.
 * - `file`: relative path, no `..` segment, no backslash, `.f32`/`.npy`.
 * - `engine`: must be exactly `"meanvc2"`. Beatrice/Flamingo weights
 *   use a different embedding space and are rejected, never silently
 *   registered as MeanVC2 embeddings.
 * - `dim`: must equal the expected embedding dimension (256).
 * - `sha256`: optional pin (64 lowercase hex); when present the file
 *   bytes must match. `requireSha256: true` makes the pin mandatory.
 * - `license`/`source`: optional bounded provenance strings, carried
 *   through in the returned summary (not enforced).
 *
 * Registration delegates to the handle: native Chelsea/ChelseaSync
 * handles expose `registerEmbeddingFile` (the shared C++ loader
 * re-validates from disk); any other handle exposing
 * `registerEmbedding(name, values)` (fakes in tests, duck-typed
 * wrappers) receives the purely-loaded values. Sync and async handles
 * are both supported (`await` works for either).
 *
 * See docs/embeddings.md for the full format/provenance/rights spec.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
	invalidArg,
	assertName,
	ChelseaError,
	ChelseaErrorCode,
} = require("./errors.cjs");

/** Default expected speaker-embedding dimension (current model pack). */
const DEFAULT_EMBEDDING_DIM = 256;
/** Hard cap on one embedding file (`.f32` is 1024 bytes at dim 256). */
const MAX_EMBEDDING_FILE_BYTES = 1024 * 1024;
/** Hard cap on one catalog manifest file. */
const MAX_CATALOG_BYTES = 1024 * 1024;
/** Maximum number of entries in one catalog. */
const MAX_CATALOG_ENTRIES = 1024;

/**
 * One validated catalog entry.
 *
 * @typedef {object} EmbeddingCatalogEntry
 * @property {string} id
 * @property {string} file
 * @property {string} resolvedPath
 * @property {string} engine
 * @property {number} dim
 * @property {string | null} sha256
 * @property {string | null} license
 * @property {string | null} source
 */

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Validate the `expectedDim` option shared by all helpers here.
 *
 * @param {unknown} value Candidate option value.
 * @returns {number} The dimension to use.
 * @throws {ChelseaError} INVALID_ARGUMENT on a bad value.
 */
function expectedDimOf(value) {
	if (value === undefined) return DEFAULT_EMBEDDING_DIM;
	const n = /** @type {number} */ (value);
	if (!Number.isInteger(n) || n < 1 || n > MAX_EMBEDDING_FILE_BYTES / 4)
		throw invalidArg(
			`Invalid expectedDim: must be a positive integer (got ${value})`,
		);
	return /** @type {number} */ (value);
}

/**
 * Validate one optional bounded provenance string (license/source).
 *
 * @param {unknown} value Candidate value.
 * @param {string} field Field name for messages.
 * @param {string} idOwningEntry Entry id for messages.
 * @returns {string | null} The string, or null when absent.
 * @throws {ChelseaError} INVALID_ARGUMENT on a bad value.
 */
function provenanceField(value, field, idOwningEntry) {
	if (value === undefined || value === null) return null;
	let hasControl = false;
	if (typeof value === "string") {
		for (let i = 0; i < value.length; i++) {
			const code = value.charCodeAt(i);
			if (code < 0x20 || code === 0x7f) hasControl = true;
		}
	}
	if (typeof value !== "string" || value.length > 512 || hasControl) {
		throw invalidArg(
			`Invalid embedding catalog entry '${idOwningEntry}': ${field} must be a string of at most 512 characters without control characters`,
		);
	}
	return value;
}

/**
 * Parse + validate a catalog manifest (JSON text, Buffer, or object).
 * Entry files are resolved against `baseDir` (default: process cwd).
 * No files are read and nothing is registered by this function.
 *
 * @param {string | Buffer | object} input Manifest as JSON text/bytes or parsed object.
 * @param {string} [baseDir] Directory entry files are relative to.
 * @param {{ expectedDim?: number }} [options] Expected embedding dimension.
 * @returns {{ schemaVersion: number, baseDir: string, entries: Array<EmbeddingCatalogEntry> }} Validated catalog.
 * @throws {ChelseaError} INVALID_ARGUMENT on any schema violation.
 * @example
 * ```js
 * const { parseEmbeddingCatalog } = require('chelsea-core');
 * const catalog = parseEmbeddingCatalog(await fs.readFile('catalog.json'), '/path/to/catalog-dir');
 * ```
 */
function parseEmbeddingCatalog(input, baseDir, options = {}) {
	const expectedDim = expectedDimOf(options.expectedDim);
	const base = path.resolve(baseDir ?? process.cwd());
	/** @type {unknown} */
	let doc = input;
	if (typeof input === "string" || Buffer.isBuffer(input)) {
		const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
		if (Buffer.byteLength(text, "utf8") > MAX_CATALOG_BYTES)
			throw invalidArg(
				`Invalid embedding catalog: manifest exceeds ${MAX_CATALOG_BYTES} bytes`,
			);
		try {
			doc = JSON.parse(text);
		} catch (e) {
			throw invalidArg(
				`Invalid embedding catalog: not valid JSON (${e instanceof Error ? e.message : String(e)})`,
			);
		}
	}
	if (!doc || typeof doc !== "object" || Array.isArray(doc))
		throw invalidArg("Invalid embedding catalog: top level must be an object");
	const root = /** @type {Record<string, unknown>} */ (doc);
	if (root.schema_version !== 1)
		throw invalidArg(
			`Invalid embedding catalog: schema_version must be 1 (got ${JSON.stringify(root.schema_version)})`,
		);
	const rawEntries = root.embeddings;
	if (
		!Array.isArray(rawEntries) ||
		rawEntries.length < 1 ||
		rawEntries.length > MAX_CATALOG_ENTRIES
	) {
		throw invalidArg(
			`Invalid embedding catalog: embeddings must be an array of 1..${MAX_CATALOG_ENTRIES} entries`,
		);
	}
	const seen = new Set();
	/** @type {Array<EmbeddingCatalogEntry>} */
	const entries = [];
	for (const raw of rawEntries) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw invalidArg(
				"Invalid embedding catalog: each entry must be an object",
			);
		const e = /** @type {Record<string, unknown>} */ (raw);
		const id = e.id;
		if (typeof id !== "string" || !ID_RE.test(id) || id.includes("..")) {
			throw invalidArg(
				`Invalid embedding catalog entry id ${JSON.stringify(id)}: expected [a-z0-9][a-z0-9._-]{0,63} with no '..'`,
			);
		}
		if (seen.has(id))
			throw invalidArg(
				`Invalid embedding catalog: duplicate embedding id '${id}'`,
			);
		seen.add(id);
		const file = e.file;
		if (
			typeof file !== "string" ||
			file.length === 0 ||
			file.length > 512 ||
			path.isAbsolute(file) ||
			/^[a-zA-Z]:/.test(file) ||
			file.includes("\\") ||
			file.split("/").includes("..") ||
			!(file.endsWith(".f32") || file.endsWith(".npy"))
		) {
			throw invalidArg(
				`Invalid embedding catalog entry '${id}': file must be a relative .f32/.npy path without '..' or backslashes (got ${JSON.stringify(file)})`,
			);
		}
		if (e.engine !== "meanvc2") {
			throw invalidArg(
				`Invalid embedding catalog entry '${id}': engine must be "meanvc2" (got ${JSON.stringify(e.engine)}); Beatrice/Flamingo weights use a different embedding space and must not be registered as MeanVC2 embeddings`,
			);
		}
		const dim = e.dim === undefined ? expectedDim : e.dim;
		if (dim !== expectedDim)
			throw invalidArg(
				`Invalid embedding catalog entry '${id}': dim must be ${expectedDim} (got ${JSON.stringify(e.dim)})`,
			);
		let sha256 = null;
		if (e.sha256 !== undefined && e.sha256 !== null) {
			if (typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256))
				throw invalidArg(
					`Invalid embedding catalog entry '${id}': sha256 must be 64 lowercase hex characters`,
				);
			sha256 = e.sha256;
		}
		entries.push({
			id,
			file,
			resolvedPath: path.resolve(base, file),
			engine: "meanvc2",
			dim: expectedDim,
			sha256,
			license: provenanceField(e.license, "license", id),
			source: provenanceField(e.source, "source", id),
		});
	}
	return { schemaVersion: 1, baseDir: base, entries };
}

/**
 * Parse restricted `.npy` bytes (v1/v2, descr `<f4`, C order, shape
 * `(dim,)` or `(1, dim)`). Mirrors the C++ core parser exactly.
 *
 * @param {Buffer} bytes Complete file bytes.
 * @param {string} fileForMessage Path used in error messages.
 * @returns {Float32Array} Parsed values (dimension checked by caller).
 * @throws {ChelseaError} INVALID_ARGUMENT on any format violation.
 */
function parseNpyBytes(bytes, fileForMessage) {
	/**
	 * @param {string} why Violation detail.
	 * @returns {never} Always throws.
	 */
	const bad = (why) => {
		throw invalidArg(`Invalid embedding .npy file ${fileForMessage}: ${why}`);
	};
	if (
		bytes.length < 10 ||
		bytes[0] !== 0x93 ||
		bytes.toString("latin1", 1, 6) !== "NUMPY"
	)
		bad("missing .npy magic");
	const major = bytes[6];
	let headerOff;
	let headerLen;
	if (major === 1) {
		headerLen = bytes.readUInt16LE(8);
		headerOff = 10;
	} else if (major === 2 || major === 3) {
		if (bytes.length < 12) bad("truncated header");
		headerLen = bytes.readUInt32LE(8);
		headerOff = 12;
	} else {
		bad(`unsupported .npy version ${major}`);
	}
	if (headerOff + headerLen > bytes.length)
		bad("header extends past end of file");
	const header = bytes.toString("latin1", headerOff, headerOff + headerLen);
	if (!header.includes("<f4") || header.includes("float32"))
		bad("descr must be little-endian float32 ('<f4')");
	const fa = header.indexOf("fortran_order");
	if (fa !== -1) {
		const colon = header.indexOf(":", fa);
		const segEnd = header.slice(colon === -1 ? fa : colon).search(/[,}]/);
		const segment = header.slice(
			colon === -1 ? fa : colon,
			segEnd === -1 ? undefined : (colon === -1 ? fa : colon) + segEnd,
		);
		if (segment.includes("True")) bad("fortran_order arrays are not supported");
	}
	const sa = header.indexOf("shape");
	if (sa === -1) bad("missing shape");
	const open = header.indexOf("(", sa);
	const close = open === -1 ? -1 : header.indexOf(")", open);
	if (open === -1 || close === -1) bad("malformed shape");
	const parts = header
		.slice(open + 1, close)
		.split(",")
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
	/** @type {number[]} */
	const shape = [];
	for (const part of parts) {
		if (!/^\d+$/.test(part)) bad("malformed shape entry");
		shape.push(Number(part));
	}
	if (!(shape.length === 1 || (shape.length === 2 && shape[0] === 1)))
		bad("shape must be (dim,) or (1, dim)");
	const total = shape[shape.length - 1];
	if (total === undefined) bad("shape must be (dim,) or (1, dim)");
	const data = bytes.subarray(headerOff + headerLen);
	if (data.length !== total * 4)
		bad(
			`data size does not match shape (expected ${total * 4} bytes, got ${data.length})`,
		);
	const out = new Float32Array(total);
	for (let i = 0; i < total; i++) out[i] = data.readFloatLE(i * 4);
	return out;
}

/**
 * Load + validate one embedding file from disk (pure JavaScript;
 * bounded read, restricted formats, finite + exact-dimension checks).
 *
 * @param {string} file Path to a `.f32` (raw f32le) or `.npy` file.
 * @param {{ expectedDim?: number }} [options] Expected dimension (default 256).
 * @returns {{ values: Float32Array, dim: number, bytes: number, sha256: string }} Loaded embedding + file facts.
 * @throws {ChelseaError} INVALID_ARGUMENT on unreadable/oversized/invalid files.
 * @example
 * ```js
 * const { values, sha256 } = loadEmbeddingFile('voices/my-voice.f32');
 * ```
 */
function loadEmbeddingFile(file, options = {}) {
	const expectedDim = expectedDimOf(options.expectedDim);
	if (typeof file !== "string" || file.length === 0)
		throw invalidArg("Embedding file path must be a non-empty string");
	const abs = path.resolve(file);
	let stat;
	try {
		stat = fs.statSync(abs);
	} catch (e) {
		throw invalidArg(
			`Cannot open embedding file: ${abs} (${e instanceof Error ? e.message : String(e)})`,
		);
	}
	if (stat.size > MAX_EMBEDDING_FILE_BYTES)
		throw invalidArg(
			`Embedding file too large (${stat.size} bytes, max ${MAX_EMBEDDING_FILE_BYTES}): ${abs}`,
		);
	const bytes = fs.readFileSync(abs);
	const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
	/** @type {Float32Array} */
	let values;
	if (abs.endsWith(".npy")) {
		values = parseNpyBytes(bytes, abs);
	} else if (abs.endsWith(".f32")) {
		if (bytes.length % 4 !== 0)
			throw invalidArg(
				`Invalid embedding .f32 file ${abs}: size is not a multiple of 4 bytes`,
			);
		values = new Float32Array(bytes.length / 4);
		for (let i = 0; i < values.length; i++)
			values[i] = bytes.readFloatLE(i * 4);
	} else {
		throw invalidArg(
			`Unsupported embedding file extension (expected .f32 or .npy): ${abs}`,
		);
	}
	if (values.length !== expectedDim)
		throw invalidArg(
			`Invalid embedding file ${abs}: dimension mismatch (got ${values.length}, expected ${expectedDim})`,
		);
	for (let i = 0; i < values.length; i++) {
		if (!Number.isFinite(values[i]))
			throw invalidArg(
				`Invalid embedding file ${abs}: must contain only finite values (index ${i} is ${values[i]})`,
			);
	}
	return { values, dim: values.length, bytes: bytes.length, sha256 };
}

/**
 * Inspect one embedding file without returning its values (the file
 * is still fully parsed and finite-checked, mirroring the C ABI).
 *
 * @param {string} file Path to a `.f32` or `.npy` file.
 * @param {{ expectedDim?: number }} [options] Expected dimension (default 256).
 * @returns {{ dim: number, bytes: number, sha256: string }} File facts.
 * @throws {ChelseaError} INVALID_ARGUMENT on any problem (see loadEmbeddingFile).
 */
function inspectEmbeddingFile(file, options = {}) {
	const loaded = loadEmbeddingFile(file, options);
	return { dim: loaded.dim, bytes: loaded.bytes, sha256: loaded.sha256 };
}

/**
 * Load a JSON embedding catalog and register every entry on `handle`.
 * All entries (schema, files, hashes) are validated BEFORE the first
 * registration, so a bad catalog never leaves a half-registered set.
 * Per-entry registration then delegates to `handle.registerEmbeddingFile`
 * when present (native handles; the C++ core re-validates from disk),
 * otherwise to `handle.registerEmbedding(name, values)`.
 *
 * @param {object} handle Chelsea handle (sync or async) or duck-typed equivalent.
 * @param {string} catalogPath Path to the catalog JSON manifest.
 * @param {{ overwrite?: boolean, requireSha256?: boolean, expectedDim?: number }} [options] Registration options.
 * @returns {Promise<{ ids: string[], entries: Array<object> }>} Registered ids + per-entry file facts (no values).
 * @throws {ChelseaError} INVALID_ARGUMENT on catalog/file violations;
 *   registry errors from the handle propagate unchanged.
 * @example
 * ```js
 * const summary = await loadEmbeddingCatalog(v, 'catalog.json');
 * await v.selectEmbedding(summary.ids[0]);
 * ```
 */
async function loadEmbeddingCatalog(handle, catalogPath, options = {}) {
	if (!handle || typeof handle !== "object")
		throw invalidArg("loadEmbeddingCatalog requires a Chelsea handle");
	/**
	 * Duck-typed handle surface used below.
	 *
	 * @typedef {object} CatalogHandleLike
	 * @property {(name: string, file: string, options?: object) => unknown} [registerEmbeddingFile]
	 * @property {(name: string, values: Float32Array, overwrite?: boolean) => unknown} [registerEmbedding]
	 */
	const h = /** @type {CatalogHandleLike} */ (handle);
	const hasFileRegister = typeof h.registerEmbeddingFile === "function";
	const hasRegister = typeof h.registerEmbedding === "function";
	if (!hasFileRegister && !hasRegister)
		throw invalidArg(
			"loadEmbeddingCatalog handle must expose registerEmbeddingFile() or registerEmbedding()",
		);
	if (typeof catalogPath !== "string" || catalogPath.length === 0)
		throw invalidArg("Catalog path must be a non-empty string");
	const absCatalog = path.resolve(catalogPath);
	let stat;
	try {
		stat = fs.statSync(absCatalog);
	} catch (e) {
		throw invalidArg(
			`Cannot open embedding catalog: ${absCatalog} (${e instanceof Error ? e.message : String(e)})`,
		);
	}
	if (stat.size > MAX_CATALOG_BYTES)
		throw invalidArg(
			`Embedding catalog too large (${stat.size} bytes, max ${MAX_CATALOG_BYTES}): ${absCatalog}`,
		);
	const catalogText = fs.readFileSync(absCatalog, "utf8");
	const catalog = parseEmbeddingCatalog(catalogText, path.dirname(absCatalog), {
		expectedDim: options.expectedDim,
	});
	// Validate every file (and pin) before registering anything.
	/** @type {Map<string, { values: Float32Array, dim: number, bytes: number, sha256: string }>} */
	const loadedById = new Map();
	for (const entry of catalog.entries) {
		if (options.requireSha256 && !entry.sha256)
			throw invalidArg(
				`Invalid embedding catalog entry '${entry.id}': sha256 pin is required by requireSha256`,
			);
		const loaded = loadEmbeddingFile(entry.resolvedPath, {
			expectedDim: options.expectedDim,
		});
		if (entry.sha256 && entry.sha256 !== loaded.sha256)
			throw invalidArg(
				`Embedding file sha256 mismatch for '${entry.id}': got ${loaded.sha256}, expected ${entry.sha256} (${entry.resolvedPath})`,
			);
		loadedById.set(entry.id, loaded);
	}
	const overwrite = !!options.overwrite;
	for (const entry of catalog.entries) {
		assertName(entry.id);
		const registerFile = h.registerEmbeddingFile;
		if (hasFileRegister && registerFile) {
			await registerFile.call(h, entry.id, entry.resolvedPath, {
				sha256: entry.sha256 ?? undefined,
				overwrite,
			});
		} else {
			const loaded = loadedById.get(entry.id);
			if (!loaded)
				throw invalidArg(`Internal: entry '${entry.id}' was not validated`);
			const register = h.registerEmbedding;
			if (!register)
				throw invalidArg(
					"loadEmbeddingCatalog handle must expose registerEmbeddingFile() or registerEmbedding()",
				);
			await register.call(h, entry.id, loaded.values, overwrite);
		}
	}
	return {
		ids: catalog.entries.map((e) => e.id),
		entries: catalog.entries.map((e) => {
			const loaded = loadedById.get(e.id);
			if (!loaded)
				throw invalidArg(`Internal: entry '${e.id}' was not validated`);
			return {
				id: e.id,
				file: e.file,
				engine: e.engine,
				dim: e.dim,
				sha256: loaded.sha256,
				license: e.license,
				source: e.source,
			};
		}),
	};
}

// --- Built-in catalog (phase 9) -------------------------------------------
//
// Exactly seven allowlisted MeanVC2 embeddings ship with the package
// (embeddings/builtins/, canonical data also embedded in libchelsea):
// skye, sebastien, axel, harper, quinn, justus, solara — the voices
// pinned by the original public Voracle catalog (fox3000foxy/Voracle
// voices.json), each 1024 raw bytes / 256 finite float32 values.
// The private Fortune embedding and all Beatrice/Flamingo-pack
// weights are excluded. Redistribution in Chelsea Core was confirmed
// by the project owner (phase 9); no license name is asserted for
// these assets here — see docs/embeddings.md "Built-in catalog".

/** Directory holding the bundled built-in `.f32` files + catalog.json. */
const BUILTINS_DIR = path.join(__dirname, "..", "embeddings", "builtins");

/**
 * Built-in embedding ids in catalog order.
 *
 * @type {readonly string[]}
 */
const BUILTIN_EMBEDDING_IDS = Object.freeze([
	"skye",
	"sebastien",
	"axel",
	"harper",
	"quinn",
	"justus",
	"solara",
]);

/**
 * @typedef {object} BuiltinEmbeddingEntry
 * @property {string} id
 * @property {string} file
 * @property {string} engine
 * @property {number} dim
 * @property {number} bytes
 * @property {string} sha256
 * @property {string | null} license
 * @property {string | null} source
 */

/** @type {Array<{ entry: BuiltinEmbeddingEntry, resolvedPath: string, values: Float32Array }> | null} */
let builtinCache = null;

/**
 * Parse + fully verify the bundled built-in catalog (manifest schema,
 * every file's size/dimension/finiteness and SHA-256 pin). Cached
 * after the first successful verification.
 *
 * @returns {Array<{ entry: BuiltinEmbeddingEntry, resolvedPath: string, values: Float32Array }>} Verified entries in catalog order.
 * @throws {ChelseaError} INVALID_ARGUMENT on any bundled-data problem.
 */
function verifiedBuiltins() {
	if (builtinCache) return builtinCache;
	const catalogPath = path.join(BUILTINS_DIR, "catalog.json");
	let catalogText;
	try {
		catalogText = fs.readFileSync(catalogPath, "utf8");
	} catch (e) {
		throw invalidArg(
			`Cannot open built-in embedding catalog: ${catalogPath} (${e instanceof Error ? e.message : String(e)})`,
		);
	}
	const catalog = parseEmbeddingCatalog(catalogText, BUILTINS_DIR);
	const ids = catalog.entries.map((e) => e.id);
	if (
		ids.length !== BUILTIN_EMBEDDING_IDS.length ||
		ids.some((id, i) => id !== BUILTIN_EMBEDDING_IDS[i])
	)
		throw invalidArg(
			`Built-in catalog ids mismatch (got ${ids.join(", ")}, expected ${BUILTIN_EMBEDDING_IDS.join(", ")})`,
		);
	const verified = [];
	for (const e of catalog.entries) {
		const loaded = loadEmbeddingFile(e.resolvedPath);
		if (e.sha256 && e.sha256 !== loaded.sha256)
			throw invalidArg(
				`Built-in embedding sha256 mismatch for '${e.id}': got ${loaded.sha256}, expected ${e.sha256} (${e.resolvedPath})`,
			);
		verified.push({
			entry: {
				id: e.id,
				file: e.file,
				engine: e.engine,
				dim: loaded.dim,
				bytes: loaded.bytes,
				sha256: loaded.sha256,
				license: e.license,
				source: e.source,
			},
			resolvedPath: e.resolvedPath,
			values: loaded.values,
		});
	}
	builtinCache = verified;
	return verified;
}

/**
 * Find one verified built-in by id or throw NOT_FOUND.
 *
 * @param {string} id Built-in embedding id.
 * @returns {{ entry: BuiltinEmbeddingEntry, resolvedPath: string, values: Float32Array }} Verified built-in.
 * @throws {ChelseaError} INVALID_ARGUMENT on empty id; NOT_FOUND when unknown.
 */
function findBuiltin(id) {
	if (typeof id !== "string" || id.length === 0)
		throw invalidArg("Built-in embedding id must be a non-empty string");
	for (const b of verifiedBuiltins()) if (b.entry.id === id) return b;
	throw new ChelseaError(
		ChelseaErrorCode.NOT_FOUND,
		`Unknown built-in embedding: ${id} (valid ids: ${BUILTIN_EMBEDDING_IDS.join(", ")})`,
	);
}

/**
 * List the seven built-in embeddings (id/file/engine/dim/bytes/sha256
 * plus the manifest provenance notes). Pure JavaScript over the
 * bundled files; no native addon or models needed. The bundled data
 * is fully verified (hashes included) on first use.
 *
 * @returns {Array<BuiltinEmbeddingEntry>} Entries in catalog order.
 * @throws {ChelseaError} INVALID_ARGUMENT if bundled data fails verification.
 * @example
 * ```js
 * const { listBuiltinEmbeddings } = require('chelsea-core');
 * for (const b of listBuiltinEmbeddings()) console.log(b.id, b.sha256);
 * ```
 */
function listBuiltinEmbeddings() {
	return verifiedBuiltins().map((b) => ({ ...b.entry }));
}

/**
 * Inspect one built-in embedding without returning duplicate values
 * (the bundled file is still fully parsed and hash-verified).
 *
 * @param {string} id Built-in embedding id.
 * @returns {{ id: string, dim: number, bytes: number, sha256: string }} Built-in facts.
 * @throws {ChelseaError} INVALID_ARGUMENT on empty id; NOT_FOUND when unknown.
 */
function inspectBuiltinEmbedding(id) {
	const { entry } = findBuiltin(id);
	return {
		id: entry.id,
		dim: entry.dim,
		bytes: entry.bytes,
		sha256: entry.sha256,
	};
}

/**
 * Load one built-in embedding's values (pure JavaScript over the
 * bundled file, verified against its SHA-256 pin).
 *
 * @param {string} id Built-in embedding id.
 * @returns {{ id: string, values: Float32Array, dim: number, bytes: number, sha256: string, license: string | null, source: string | null }} Loaded built-in + facts.
 * @throws {ChelseaError} INVALID_ARGUMENT on empty id; NOT_FOUND when unknown.
 */
function loadBuiltinEmbedding(id) {
	const found = findBuiltin(id);
	return {
		id: found.entry.id,
		values: found.values,
		dim: found.entry.dim,
		bytes: found.entry.bytes,
		sha256: found.entry.sha256,
		license: found.entry.license,
		source: found.entry.source,
	};
}

/**
 * Register every built-in embedding on `handle` (sync or async).
 * Delegates per entry to `handle.registerBuiltinEmbedding` when
 * present (native handles re-validate the embedded copy in C++),
 * else to `handle.registerEmbeddingFile`, else to
 * `handle.registerEmbedding(name, values)`. All bundled files and
 * hashes are verified before the first registration.
 *
 * @param {object} handle Chelsea handle (sync or async) or duck-typed equivalent.
 * @param {{ overwrite?: boolean }} [options] Registration options.
 * @returns {Promise<{ ids: string[], entries: Array<BuiltinEmbeddingEntry> }>} Registered ids + per-entry facts (no values).
 * @throws {ChelseaError} INVALID_ARGUMENT on handle/data problems; registry errors propagate unchanged.
 */
async function loadBuiltinCatalog(handle, options = {}) {
	if (!handle || typeof handle !== "object")
		throw invalidArg("loadBuiltinCatalog requires a Chelsea handle");
	/**
	 * Duck-typed handle surface used below.
	 *
	 * @typedef {object} BuiltinHandleLike
	 * @property {(id: string, options?: object) => unknown} [registerBuiltinEmbedding]
	 * @property {(name: string, file: string, options?: object) => unknown} [registerEmbeddingFile]
	 * @property {(name: string, values: Float32Array, overwrite?: boolean) => unknown} [registerEmbedding]
	 */
	const h = /** @type {BuiltinHandleLike} */ (handle);
	const hasBuiltin = typeof h.registerBuiltinEmbedding === "function";
	const hasFileRegister = typeof h.registerEmbeddingFile === "function";
	const hasRegister = typeof h.registerEmbedding === "function";
	if (!hasBuiltin && !hasFileRegister && !hasRegister)
		throw invalidArg(
			"loadBuiltinCatalog handle must expose registerBuiltinEmbedding(), registerEmbeddingFile() or registerEmbedding()",
		);
	const overwrite = !!options.overwrite;
	const verified = verifiedBuiltins();
	for (const b of verified) {
		assertName(b.entry.id);
		if (hasBuiltin && h.registerBuiltinEmbedding) {
			await h.registerBuiltinEmbedding(b.entry.id, { overwrite });
		} else if (hasFileRegister && h.registerEmbeddingFile) {
			await h.registerEmbeddingFile(b.entry.id, b.resolvedPath, {
				sha256: b.entry.sha256,
				overwrite,
			});
		} else if (h.registerEmbedding) {
			await h.registerEmbedding(b.entry.id, b.values, overwrite);
		}
	}
	return {
		ids: verified.map((b) => b.entry.id),
		entries: verified.map((b) => ({ ...b.entry })),
	};
}

module.exports = {
	DEFAULT_EMBEDDING_DIM,
	MAX_EMBEDDING_FILE_BYTES,
	MAX_CATALOG_BYTES,
	MAX_CATALOG_ENTRIES,
	BUILTIN_EMBEDDING_IDS,
	parseEmbeddingCatalog,
	loadEmbeddingFile,
	inspectEmbeddingFile,
	loadEmbeddingCatalog,
	listBuiltinEmbeddings,
	inspectBuiltinEmbedding,
	loadBuiltinEmbedding,
	loadBuiltinCatalog,
};
