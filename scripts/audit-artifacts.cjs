"use strict";

/**
 * Artifact audit for staged native distribution trees (phase 8).
 *
 * Walks one or more staged directories (a Node prebuild slot, a Python
 * `_native/` directory, a CMake install tree, an Android `jniLibs/`
 * directory, ...) and verifies:
 *
 *   1. no model weights, non-allowlisted embeddings, caches, or
 *      private-looking files are present (same forbidden sets as
 *      scripts/prepack-audit.cjs; the seven phase-9 pinned built-ins
 *      under a `builtins/` directory are the sole .f32 exception);
 *   2. no symlinks (they can smuggle files outside the audited tree and
 *      npm refuses to pack them portably);
 *   3. optionally, `SHA256SUMS` next to the binaries verifies, or is
 *      (re)written with `--write-sums`.
 *
 * Usage:
 *   node scripts/audit-artifacts.cjs [--write-sums] <dir> [<dir> ...]
 *
 * Exits non-zero on any violation. Runs on Linux/macOS/Windows
 * (pure Node, no shell tools). See docs/distribution.md.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const FORBIDDEN_EXT = new Set([
	".onnx",
	".npy",
	".npz",
	".bin",
	".pt",
	".pth",
	".safetensors",
	".weights",
	".f32",
	".pyc",
	".a",
	".o",
	".obj",
]);
const FORBIDDEN_DIRS = new Set([
	"deps",
	"models",
	"embeddings",
	"__pycache__",
	"node_modules",
	".git",
	"build",
]);
const FORBIDDEN_NAME_PARTS = ["fortune", "flamingo", "private", "target.npy"];

// Phase 9: the seven allowlisted built-ins (original public Voracle
// MeanVC2 catalog pins; owner-confirmed redistribution — see
// docs/embeddings.md) are the ONLY .f32 files an artifact tree may
// contain, and only directly under a `builtins/` directory with the
// pinned size + SHA-256. Everything else .f32 still fails.
const BUILTIN_PINS = new Map([
	[
		"skye.f32",
		"3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad",
	],
	[
		"sebastien.f32",
		"6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044",
	],
	[
		"axel.f32",
		"be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014",
	],
	[
		"harper.f32",
		"59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4",
	],
	[
		"quinn.f32",
		"93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050",
	],
	[
		"justus.f32",
		"74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466",
	],
	[
		"solara.f32",
		"c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5",
	],
]);

/**
 * Whether `file` is an allowlisted built-in (name + parent dir +
 * size + SHA-256 pin).
 *
 * @param {string} file Absolute path.
 * @returns {boolean} True only for the seven pinned built-ins.
 */
function isAllowlistedBuiltin(file) {
	const pin = BUILTIN_PINS.get(path.basename(file));
	if (!pin) return false;
	if (path.basename(path.dirname(file)) !== "builtins") return false;
	try {
		const bytes = fs.readFileSync(file);
		if (bytes.length !== 1024) return false;
		return crypto.createHash("sha256").update(bytes).digest("hex") === pin;
	} catch {
		return false;
	}
}

/**
 * @param {string} dir Directory to walk.
 * @param {string[]} [out] Accumulator.
 * @returns {string[]} Absolute file paths (symlinks included as entries).
 */
function walk(dir, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (entry.isFile() || entry.isSymbolicLink()) out.push(full);
	}
	return out;
}

/**
 * @param {string} file Absolute path.
 * @returns {string} Lowercase hex SHA-256 of the file bytes.
 */
function sha256(file) {
	return crypto
		.createHash("sha256")
		.update(fs.readFileSync(file))
		.digest("hex");
}

const args = process.argv.slice(2);
const writeSums = args.includes("--write-sums");
const dirs = args.filter((a) => a !== "--write-sums");
if (dirs.length === 0) {
	console.error(
		"usage: node scripts/audit-artifacts.cjs [--write-sums] <dir> [<dir> ...]",
	);
	process.exit(2);
}

const problems = [];
for (const dirArg of dirs) {
	const dir = path.resolve(dirArg);
	if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
		problems.push(`not a directory: ${dir}`);
		continue;
	}
	const files = walk(dir).filter((f) => path.basename(f) !== "SHA256SUMS");
	for (const file of files) {
		const rel = path.relative(dir, file);
		const name = path.basename(file).toLowerCase();
		const ext = path.extname(file).toLowerCase();
		if (fs.lstatSync(file).isSymbolicLink()) {
			problems.push(`symlink in artifact tree: ${rel}`);
			continue;
		}
		// Phase 9 allowlist (see BUILTIN_PINS): pinned built-ins only.
		if (isAllowlistedBuiltin(file)) continue;
		if (
			rel.split(path.sep).some((part) => FORBIDDEN_DIRS.has(part.toLowerCase()))
		) {
			problems.push(`file under forbidden directory: ${rel}`);
			continue;
		}
		if (FORBIDDEN_NAME_PARTS.some((part) => name.includes(part))) {
			problems.push(`private/embedding-like file: ${rel}`);
			continue;
		}
		if (FORBIDDEN_EXT.has(ext)) {
			problems.push(`weight/cache/object file in artifact tree: ${rel}`);
		}
	}
	// Checksums.
	const sumsPath = path.join(dir, "SHA256SUMS");
	if (writeSums) {
		const lines = files
			.map(
				(f) =>
					`${sha256(f)}  ${path.relative(dir, f).split(path.sep).join("/")}`,
			)
			.sort();
		fs.writeFileSync(sumsPath, `${lines.join("\n")}\n`);
		console.log(`wrote ${sumsPath} (${lines.length} entries)`);
	} else if (fs.existsSync(sumsPath)) {
		for (const line of fs.readFileSync(sumsPath, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
			if (!m) {
				problems.push(`malformed SHA256SUMS line in ${dir}: ${line}`);
				continue;
			}
			const target = path.join(dir, m[2]);
			if (!fs.existsSync(target)) {
				problems.push(`SHA256SUMS entry missing on disk: ${m[2]}`);
			} else if (sha256(target) !== m[1]) {
				problems.push(`SHA256SUMS mismatch: ${m[2]}`);
			}
		}
	}
	for (const f of files) {
		console.log(
			`${sha256(f)}  ${path.relative(dir, f).split(path.sep).join("/")}`,
		);
	}
}

if (problems.length) {
	console.error("artifact audit FAILED:");
	for (const p of problems) console.error(`  - ${p}`);
	process.exit(1);
}
console.log(
	"artifact audit OK: no weights/caches/symlinks; only allowlisted builtins (.f32, SHA-256 verified) permitted; checksums verified.",
);
