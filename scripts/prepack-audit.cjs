"use strict";

/**
 * Prepack audit for the chelsea-core tarball.
 *
 * `npm pack` includes only the `files` whitelist in package.json (plus
 * package.json itself and README if present). There is no project
 * LICENSE because no Chelsea license has been selected yet; the
 * template-derived MIT notice ships separately as LICENSE-MIT. This script
 * verifies that whitelist against the actual tree before packing:
 *
 *   1. every required entry exists;
 *   2. no forbidden files (model weights, private/synthetic embeddings,
 *      build directories, dependency trees, caches) sit under any
 *      whitelisted directory and would be packed;
 *   3. the optional Linux prebuild contains only reviewed binaries
 *      (chelsea_node.node + its libchelsea/onnxruntime companions).
 *
 * Run directly (`node scripts/prepack-audit.cjs`) for a check-only audit,
 * or let `prepack` run it before `npm pack`. Exits non-zero on any hit.
 * After `npm pack`, audit the tarball itself with:
 *   tar -tzf chelsea-core-0.1.0.tgz
 */

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const pkg = JSON.parse(
	fs.readFileSync(path.join(root, "package.json"), "utf8"),
);

const REQUIRED = [
	"lib/index.cjs",
	"lib/worker.cjs",
	"lib/errors.cjs",
	"lib/stream.cjs",
	"lib/wav.cjs",
	"lib/embeddings.cjs",
	"index.d.ts",
	"package.json",
	"LICENSE-MIT",
	"CREDITS.md",
];

// Extensions that must never be packed (weights / private data / caches).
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
	".so",
	".dll",
	".dylib",
]);
// Directory names that must never be packed.
const FORBIDDEN_DIRS = new Set([
	"deps",
	"models",
	"embeddings",
	"__pycache__",
	"node_modules",
	".git",
]);
// File-name fragments that must never be packed.
const FORBIDDEN_NAME_PARTS = ["fortune", "flamingo", "private", "target.npy"];
// Native libraries allowed inside the Linux prebuild convention only.
const ALLOWED_PREBUILD_FILES = new Set([
	"chelsea_node.node",
	"libchelsea.so",
	"libchelsea.so.2",
	"libonnxruntime.so",
	"libonnxruntime.so.1",
	"libonnxruntime.so.1.32.0",
	"libonnxruntime_providers_shared.so",
]);

/**
 * Recursively collect files/symlinks under a directory.
 *
 * @param {string} dir Directory to walk.
 * @param {string[]} [out] Accumulator (internal).
 * @returns {string[]} Absolute paths of files found.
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
 * @param {string} p Absolute path.
 * @returns {string} Path relative to the package root.
 */
function rel(p) {
	return path.relative(root, p);
}

const problems = [];

// 1. Required entries exist.
for (const req of REQUIRED) {
	if (!fs.existsSync(path.join(root, req)))
		problems.push(`missing required file: ${req}`);
}

// 2./3. Audit every `files` entry against the actual tree.
for (const entry of pkg.files || []) {
	const abs = path.join(root, entry);
	if (!fs.existsSync(abs)) {
		// The prebuild directory is optional (build-from-source installs
		// land there only when explicitly staged); a missing one is fine.
		if (entry.startsWith("prebuilds/")) continue;
		problems.push(`package.json "files" entry does not exist: ${entry}`);
		continue;
	}
	const files = fs.statSync(abs).isDirectory() ? walk(abs) : [abs];
	const inPrebuild = entry.startsWith("prebuilds/");
	for (const file of files) {
		const r = rel(file);
		const name = path.basename(file).toLowerCase();
		const ext = path.extname(file).toLowerCase();

		// Symlinks are rejected outright: they can smuggle private files in.
		if (fs.lstatSync(file).isSymbolicLink()) {
			problems.push(`symlink would be packed: ${r}`);
			continue;
		}
		if (FORBIDDEN_DIRS.has(path.basename(path.dirname(file)))) {
			problems.push(`file under forbidden directory would be packed: ${r}`);
			continue;
		}
		if (FORBIDDEN_NAME_PARTS.some((part) => name.includes(part))) {
			problems.push(`private/embedding-like file would be packed: ${r}`);
			continue;
		}
		if (inPrebuild) {
			if (
				name !== path.basename(file) ||
				!ALLOWED_PREBUILD_FILES.has(path.basename(file))
			) {
				problems.push(`unexpected file in prebuild would be packed: ${r}`);
			}
			continue;
		}
		if (FORBIDDEN_EXT.has(ext)) {
			problems.push(`binary/weight/cache file would be packed: ${r}`);
		}
	}
}

// License: no Chelsea project license selected yet, so the package must
// not claim one. The template MIT notice ships separately as LICENSE-MIT
// (required above) and covers only template-derived files; a root
// LICENSE would wrongly claim MIT for the whole package.
if (pkg.license)
	problems.push(
		`package.json declares license "${pkg.license}" but no project license has been selected`,
	);
if (fs.existsSync(path.join(root, "LICENSE"))) {
	problems.push(
		"LICENSE file present at repo root but no project license has been selected; use LICENSE-MIT for template-derived files only",
	);
}
// `--check-only` (pack:check) runs the same audit without packing.
if (process.argv.includes("--check-only")) {
	// fall through to the shared verdict below
}

// Runtime dependencies: none by design (zero-dependency package).
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
	problems.push(
		`unexpected runtime dependencies: ${Object.keys(pkg.dependencies).join(", ")}`,
	);
}

if (problems.length) {
	console.error("prepack audit FAILED:");
	for (const p of problems) console.error(`  - ${p}`);
	process.exit(1);
}

console.log(
	"prepack audit OK: whitelist entries exist, no weights/embeddings/caches/symlinks " +
		"under packed paths, prebuild limited to reviewed binaries, no project license claimed, " +
		"template MIT notice (LICENSE-MIT) present, no runtime dependencies.",
);
