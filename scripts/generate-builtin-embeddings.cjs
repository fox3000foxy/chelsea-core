"use strict";

/**
 * Generate (or verify) the C++ built-in embedding table (phase 9).
 *
 * Canonical data lives in embeddings/builtins/ (catalog.json pins +
 * seven allowlisted .f32 files). This script:
 *   1. verifies every pin (size 1024, SHA-256, 256 finite f32le values);
 *   2. verifies the Python package copy (python/chelsea_core/builtins/)
 *      is byte-identical to the canonical copy;
 *   3. regenerates engine/src/builtin_embeddings.cpp deterministically.
 *
 * Usage:
 *   node scripts/generate-builtin-embeddings.cjs            # verify + regenerate
 *   node scripts/generate-builtin-embeddings.cjs --check    # verify only, no writes
 *   node scripts/generate-builtin-embeddings.cjs --sync-python
 *       copy canonical builtins -> python/chelsea_core/builtins/ first
 *
 * Exits non-zero on any mismatch. See docs/embeddings.md.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const builtinsDir = path.join(root, "embeddings", "builtins");
const pythonBuiltinsDir = path.join(root, "python", "chelsea_core", "builtins");
const outFile = path.join(root, "engine", "src", "builtin_embeddings.cpp");

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const syncPython = args.includes("--sync-python");

/**
 * @param {unknown} e Caught value.
 * @returns {string} Printable message.
 */
function msg(e) {
	return e instanceof Error ? e.message : String(e);
}

const catalogPath = path.join(builtinsDir, "catalog.json");
let catalog;
try {
	catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
} catch (e) {
	console.error(`FAIL: cannot read ${catalogPath}: ${msg(e)}`);
	process.exit(1);
}
const catalogEmbeddings = catalog?.embeddings;
if (
	catalog?.schema_version !== 1 ||
	!Array.isArray(catalogEmbeddings) ||
	catalogEmbeddings.length !== 7
) {
	console.error(
		"FAIL: embeddings/builtins/catalog.json must pin exactly 7 embeddings (schema_version 1)",
	);
	process.exit(1);
}

if (syncPython) {
	fs.mkdirSync(pythonBuiltinsDir, { recursive: true });
	for (const name of fs.readdirSync(builtinsDir).sort()) {
		fs.copyFileSync(
			path.join(builtinsDir, name),
			path.join(pythonBuiltinsDir, name),
		);
	}
	console.log(`synced embeddings/builtins/ -> ${pythonBuiltinsDir}`);
}

const problems = [];
/** @type {Array<{ id: string, sha256: string, bytes: Buffer }>} */
const verified = [];
for (const entry of catalog.embeddings) {
	const id = entry.id;
	const file = entry.file;
	const expectedSha = entry.sha256;
	if (entry.engine !== "meanvc2" || entry.dim !== 256)
		problems.push(`${id}: manifest must pin engine "meanvc2", dim 256`);
	if (file !== `${id}.f32`)
		problems.push(`${id}: manifest file must be ${id}.f32 (got ${file})`);
	const p = path.join(builtinsDir, file);
	if (!fs.existsSync(p)) {
		problems.push(`${id}: missing file ${p}`);
		continue;
	}
	const bytes = fs.readFileSync(p);
	const sha = crypto.createHash("sha256").update(bytes).digest("hex");
	if (bytes.length !== 1024)
		problems.push(`${id}: expected 1024 bytes, got ${bytes.length}`);
	if (sha !== expectedSha)
		problems.push(`${id}: sha256 mismatch (got ${sha}, pin ${expectedSha})`);
	for (let i = 0; i < bytes.length / 4; i++) {
		if (!Number.isFinite(bytes.readFloatLE(i * 4))) {
			problems.push(`${id}: non-finite value at index ${i}`);
			break;
		}
	}
	// Python package copy must be byte-identical.
	const pyPath = path.join(pythonBuiltinsDir, file);
	if (!fs.existsSync(pyPath)) {
		problems.push(`${id}: missing Python copy ${pyPath} (run --sync-python)`);
	} else if (!fs.readFileSync(pyPath).equals(bytes)) {
		problems.push(
			`${id}: Python copy differs from canonical (${pyPath}; run --sync-python)`,
		);
	}
	verified.push({ id, sha256: expectedSha, bytes });
}
const pyCatalog = path.join(pythonBuiltinsDir, "catalog.json");
if (
	!fs.existsSync(pyCatalog) ||
	!fs.readFileSync(pyCatalog).equals(fs.readFileSync(catalogPath))
)
	problems.push(
		"Python catalog.json differs from canonical (run --sync-python)",
	);

if (problems.length) {
	console.error("builtin embedding verification FAILED:");
	for (const p of problems) console.error(`  - ${p}`);
	process.exit(1);
}
console.log(
	`verify OK: ${verified.length} built-ins (size/sha256/finite/Python copy)`,
);

if (checkOnly) {
	console.log("--check: no files written");
	process.exit(0);
}

/**
 * Render the C++ table body for one embedding.
 *
 * @param {{ id: string, bytes: Buffer }} v Verified embedding.
 * @returns {string} C++ source block.
 */
function renderEmbedding(v) {
	const name = `kBuiltin${v.id[0].toUpperCase()}${v.id.slice(1)}`;
	const lines = [];
	for (let off = 0; off < v.bytes.length; off += 12) {
		const chunk = [...v.bytes.subarray(off, off + 12)]
			.map((b) => `0x${b.toString(16).padStart(2, "0")}`)
			.join(", ");
		lines.push(`    ${chunk},`);
	}
	return (
		`const unsigned char ${name}[] = {\n${lines.join("\n")}\n};\n\n` +
		`const BuiltinBytes kBuiltin${v.id[0].toUpperCase()}${v.id.slice(1)}Info = ` +
		`{"${v.id}", ${name}, sizeof(${name}), "${v.sha256}"};\n`
	);
}

const body = verified.map(renderEmbedding).join("\n");
const tableName = (id) => `kBuiltin${id[0].toUpperCase()}${id.slice(1)}Info`;
const tableRows = verified.map((v) => `    ${tableName(v.id)},`).join("\n");

const source = `// GENERATED by scripts/generate-builtin-embeddings.cjs - do not edit by hand.
// Canonical data: embeddings/builtins/ (catalog.json pins + *.f32 files).
// Exactly seven allowlisted MeanVC2 built-ins (phase 9); see
// docs/embeddings.md "Built-in catalog" for provenance/permissions.

#include "builtin_embeddings.hpp"

#include "embedding_catalog.hpp"

#include <cstdint>
#include <cstring>

namespace chelsea_abi {
namespace {

struct BuiltinBytes {
    const char* id;
    const unsigned char* data;
    std::size_t bytes;
    const char* sha256;
};

${body}
const BuiltinBytes kBuiltins[] = {
${tableRows}
};

float read_le_f32(const unsigned char* p) {
    uint32_t u = uint32_t(p[0]) | (uint32_t(p[1]) << 8) |
                 (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
    float f;
    std::memcpy(&f, &u, sizeof(f));
    return f;
}

} // namespace

std::vector<BuiltinEmbeddingInfo> builtin_embedding_catalog() {
    std::vector<BuiltinEmbeddingInfo> out;
    out.reserve(sizeof(kBuiltins) / sizeof(kBuiltins[0]));
    for (const auto& b : kBuiltins) {
        BuiltinEmbeddingInfo info;
        info.id = b.id;
        info.bytes = b.bytes;
        info.dim = b.bytes / 4;
        info.sha256 = b.sha256;
        out.push_back(info);
    }
    return out;
}

const BuiltinEmbeddingInfo* find_builtin_embedding(const std::string& id) {
    static const std::vector<BuiltinEmbeddingInfo> catalog =
        builtin_embedding_catalog();
    for (const auto& info : catalog)
        if (info.id == id)
            return &info;
    return nullptr;
}

std::vector<float> load_builtin_embedding(const std::string& id) {
    if (id.empty())
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Built-in embedding id must be non-empty");
    const BuiltinBytes* found = nullptr;
    for (const auto& b : kBuiltins)
        if (id == b.id) {
            found = &b;
            break;
        }
    if (!found)
        fail(CHELSEA_ERR_NOT_FOUND,
             "Unknown built-in embedding: " + id +
                 " (see chelsea_builtin_embedding_count / _id)");
    if (found->bytes % 4 != 0 || found->bytes / 4 != kSpeakerEmbeddingDim)
        fail(CHELSEA_ERR_INTERNAL,
             "Built-in embedding '" + id + "' has corrupt dimensions");
    const std::string actual = sha256_hex(found->data, found->bytes);
    if (actual != found->sha256)
        fail(CHELSEA_ERR_INTERNAL,
             "Built-in embedding '" + id +
                 "' failed its SHA-256 pin check (build corruption?): got " +
                 actual);
    std::vector<float> values(found->bytes / 4);
    for (std::size_t i = 0; i < values.size(); ++i)
        values[i] = read_le_f32(found->data + 4 * i);
    validate_values(values.data(), values.size(), kSpeakerEmbeddingDim,
                    ("Built-in embedding '" + id + "'").c_str());
    return values;
}

void register_builtin_embedding(
    EmbeddingRegistry& registry,
    const std::string& id,
    bool overwrite
) {
    auto values = load_builtin_embedding(id);
    registry.register_embedding(id.c_str(), values.data(), values.size(),
                                overwrite);
}

} // namespace chelsea_abi
`;

fs.writeFileSync(outFile, source);
console.log(`wrote ${outFile} (${source.length} bytes)`);
