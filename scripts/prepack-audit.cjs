"use strict";

/**
 * Prepack audit for the chelsea-core tarball.
 *
 * `npm pack` includes only the `files` whitelist in package.json (plus
 * package.json itself and README if present). Since the models-v1
 * distribution split, the tarball carries NO ONNX weights (the bundled
 * 220 MB tarball exceeded npm's publish limit, HTTP 413): only the
 * model catalog pins (`models/catalog.json` + `SHA256SUMS`, verified
 * against the approved pin set below) and license texts ship; the five
 * pinned files themselves are GitHub release `models-v1` assets,
 * fetched on first use (see lib/models.cjs). Chelsea's own code is
 * MIT, Copyright (c) 2026 fox3000foxy (LICENSE); the template-derived
 * notice ships in THIRD_PARTY_NOTICES.md. This script verifies the
 * whitelist against the actual tree before packing:
 *
 *   1. every required entry exists;
 *   2. no forbidden files (ANY `.onnx` weight in the tarball,
 *      non-allowlisted embeddings, build directories, dependency
 *      trees, caches) sit under any whitelisted directory and would be
 *      packed — the only `.f32` files allowed are the seven phase-9
 *      built-ins under `embeddings/builtins/`, verified by pin;
 *   3. any staged prebuild slot contains only reviewed binaries
 *      (chelsea_node.node + its libchelsea/onnxruntime companions);
 *   4. the license/platform gates hold: package.json declares MIT and
 *      carries no os/cpu/libc restriction and no optionalDependencies
 *      (universal single-package layout; the native prebuild for the
 *      host downloads on first use against native/catalog.json pins
 *      and never enters this tarball, and there are no install
 *      scripts).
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
	"lib/models.cjs",
	"lib/download-models.cjs",
	"lib/native.cjs",
	"lib/download-native.cjs",
	"lib/stream.cjs",
	"lib/wav.cjs",
	"lib/embeddings.cjs",
	"native/catalog.json",
	"embeddings/builtins/catalog.json",
	"embeddings/builtins/skye.f32",
	"embeddings/builtins/sebastien.f32",
	"embeddings/builtins/axel.f32",
	"embeddings/builtins/harper.f32",
	"embeddings/builtins/quinn.f32",
	"embeddings/builtins/justus.f32",
	"embeddings/builtins/solara.f32",
	"models/catalog.json",
	"models/LICENSES.md",
	"models/SHA256SUMS",
	"models/licenses/Apache-2.0.txt",
	"models/licenses/BSD-2-Clause-torchaudio.txt",
	"models/licenses/MIT-FreeV-code.txt",
	"models/licenses/MIT-Vocos.txt",
	"index.d.ts",
	"package.json",
	"LICENSE",
	"CREDITS.md",
	"THIRD_PARTY_NOTICES.md",
	"ORT-THIRD-PARTY-NOTICES.txt",
];

// Phase 9: the ONLY .f32 files that may ever be packed are these seven
// allowlisted built-ins (original public Voracle MeanVC2 catalog pins;
// owner-confirmed redistribution — see docs/embeddings.md). The audit
// verifies size + SHA-256, not just names.
const crypto = require("node:crypto");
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
 * Whether `file` is an allowlisted built-in (correct name, location,
 * size, and SHA-256 pin).
 *
 * @param {string} file Absolute path.
 * @param {string} relPath Path relative to the package root.
 * @returns {boolean} True only for the seven pinned built-ins.
 */
function isAllowlistedBuiltin(file, relPath) {
	const pin = BUILTIN_PINS.get(path.basename(file));
	if (!pin) return false;
	if (!relPath.startsWith(`embeddings${path.sep}builtins${path.sep}`))
		return false;
	const bytes = fs.readFileSync(file);
	if (bytes.length !== 1024) return false;
	return crypto.createHash("sha256").update(bytes).digest("hex") === pin;
}

// Release 0.1.0 (models-v1 split): NO .onnx file may ever be packed
// (see header). These five pins are the approved models-v1 release
// assets; the audit verifies that models/catalog.json (which DOES
// ship) pins exactly this set — name, byte size, and SHA-256 — so the
// first-use downloader can never be pointed at different bytes than
// the owner approved (Record17 +7 pinned models; licenses in
// models/LICENSES.md, evidence in docs/model-audit.md).
const MODEL_PINS = new Map([
	[
		"fbank.onnx",
		[
			908339,
			"ecbe193170abe98a8c0ba9299e8fe21b418145aca924e351c667b9257c3e28c8",
		],
	],
	[
		"asr.onnx",
		[
			75781489,
			"27b03b3c64ef89d7d0b60e686b62f84ee5ef4f9ca943d1fab6def306721e33d9",
		],
	],
	[
		"gtm.onnx",
		[
			17441893,
			"f03ff1e9da3c373445f7518fa36fc99980fe4326447235fa89ea1923f57ee224",
		],
	],
	[
		"dit.onnx",
		[
			53572968,
			"6e56208ad1de532ffac9c0fc622049049908096dabb1b9816e9ded45a505dce3",
		],
	],
	[
		"freev.onnx",
		[
			73075887,
			"ace4b57404849c518fe0741522f1d55c2246541508c7493cf71b76b35fa7cc0a",
		],
	],
]);

/**
 * Verify the shipped catalog pins exactly the approved models-v1 set
 * (and points at the models-v1 release), so the downloader's trust
 * root in the tarball cannot drift from the approved pins.
 *
 * @param {string[]} problems Audit accumulator (mutated).
 * @returns {void}
 */
function auditCatalogPins(problems) {
	const catalogPath = path.join(root, "models", "catalog.json");
	if (!fs.existsSync(catalogPath)) return; // REQUIRED check reports it
	let catalog;
	try {
		catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
	} catch (e) {
		problems.push(
			`models/catalog.json is not valid JSON: ${e instanceof Error ? e.message : e}`,
		);
		return;
	}
	const download = catalog.download || {};
	if (download.tag !== "models-v1") {
		problems.push(
			`models/catalog.json download.tag is ${JSON.stringify(download.tag)}, expected "models-v1"`,
		);
	}
	const expectedBase =
		"https://github.com/fox3000foxy/chelsea-core/releases/download/models-v1";
	if (download.baseUrl !== expectedBase) {
		problems.push(
			`models/catalog.json download.baseUrl is ${JSON.stringify(download.baseUrl)}, expected ${expectedBase}`,
		);
	}
	const entries = Array.isArray(catalog.models) ? catalog.models : [];
	if (entries.length !== MODEL_PINS.size) {
		problems.push(
			`models/catalog.json lists ${entries.length} models, expected exactly ${MODEL_PINS.size} (models-v1 set)`,
		);
	}
	for (const entry of entries) {
		const pin = MODEL_PINS.get(entry.file);
		if (!pin) {
			problems.push(
				`models/catalog.json lists unapproved model file: ${entry.file}`,
			);
			continue;
		}
		if (entry.bytes !== pin[0] || entry.sha256 !== pin[1]) {
			problems.push(
				`models/catalog.json pin for ${entry.file} (bytes=${entry.bytes}, sha256=${entry.sha256}) does not match the approved models-v1 pin`,
			);
		}
	}
}

// Prebuild directories are per-platform staging slots (phase 8):
//   prebuilds/linux-<arch>-glibc|musl/  (.so companions)
//   prebuilds/<platform>-<arch>/       (darwin-*, win32-*; .dylib/.dll)
// Only the listed reviewed binaries may appear in each slot. See
// docs/distribution.md for the staging convention. FORBIDDEN_DIRS below
// still rejects a directory literally named "embeddings"/"models"/"deps"
// anywhere under a packed path (including inside a prebuild slot).
const COMMON_PREBUILD_FILES = new Set(["chelsea_node.node", "SHA256SUMS"]);
const PLATFORM_PREBUILD_FILES = {
	linux: new Set([
		"libchelsea.so",
		"libchelsea.so.2",
		"libonnxruntime.so",
		"libonnxruntime.so.1",
		"libonnxruntime.so.1.32.0",
		"libonnxruntime_providers_shared.so",
	]),
	darwin: new Set([
		"libchelsea.dylib",
		"libchelsea.2.dylib",
		"libonnxruntime.dylib",
		"libonnxruntime.1.dylib",
		"libonnxruntime.1.32.0.dylib",
		"libonnxruntime_providers_shared.dylib",
	]),
	win32: new Set([
		"chelsea.dll",
		"chelsea.lib",
		"onnxruntime.dll",
		"onnxruntime.lib",
		"onnxruntime_providers_shared.dll",
	]),
};
/**
 * Allowed prebuild filenames for a `prebuilds/<dir>` entry (phase 8).
 *
 * @param {string} dirName Prebuild directory name.
 * @returns {Set<string> | null} Allowed basenames, or null for unknown slots.
 */
function allowedPrebuildFiles(dirName) {
	const plat = dirName.split("-")[0];
	const base = PLATFORM_PREBUILD_FILES[plat];
	if (!base) return null;
	return new Set([...COMMON_PREBUILD_FILES, ...base]);
}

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
	".node",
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
// (Per-platform allowed prebuild sets live above, PLATFORM_PREBUILD_FILES.)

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
		// Phase 9 allowlist: exactly the seven pinned built-ins under
		// embeddings/builtins/ (name + size + SHA-256 verified). Any
		// other .f32 — anywhere — still fails below.
		if (isAllowlistedBuiltin(file, r)) continue;
		// Models-v1 split: only the catalog/docs/license texts under
		// models/ may ship. ANY .onnx anywhere in the tarball fails —
		// the weights are GitHub release assets, never npm payload.
		if (ext === ".onnx") {
			problems.push(
				`model weight would be packed (models-v1 weights ship via the GitHub release, never the npm tarball): ${r}`,
			);
			continue;
		}
		if (r.startsWith(`models${path.sep}`)) {
			const allowedModelDocs =
				r === `models${path.sep}catalog.json` ||
				r === `models${path.sep}LICENSES.md` ||
				r === `models${path.sep}SHA256SUMS` ||
				r.startsWith(`models${path.sep}licenses${path.sep}`);
			if (!allowedModelDocs) {
				problems.push(
					`non-allowlisted file under models/ would be packed (only catalog.json/LICENSES.md/SHA256SUMS/license texts may ship): ${r}`,
				);
			}
			continue;
		}
		if (ext === ".f32") {
			problems.push(
				`non-allowlisted .f32 would be packed (only the seven pinned built-ins under embeddings/builtins/ may ship): ${r}`,
			);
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
			// Per-platform slot: prebuilds/<platform>-<arch>[-libc]/ file
			const slot = path
				.relative(path.join(root, "prebuilds"), path.dirname(file))
				.split(path.sep)[0];
			const allowed = allowedPrebuildFiles(slot);
			if (!allowed || !allowed.has(path.basename(file))) {
				problems.push(`unexpected file in prebuild would be packed: ${r}`);
			}
			continue;
		}
		if (FORBIDDEN_EXT.has(ext)) {
			problems.push(`binary/weight/cache file would be packed: ${r}`);
		}
	}
}

// License gate (owner-confirmed 2026-12-19): Chelsea's own code is
// MIT, Copyright (c) 2026 fox3000foxy (LICENSE, declared in
// package.json). The template MIT notice ships in
// THIRD_PARTY_NOTICES.md and covers only template-derived
// files; model-weight licenses live under models/licenses/. The gate
// fails closed if any part of that arrangement drifts.
if (pkg.license !== "MIT") {
	problems.push(
		`package.json license is ${JSON.stringify(pkg.license)}, expected "MIT" (owner-confirmed Chelsea code license)`,
	);
} else {
	const licensePath = path.join(root, "LICENSE");
	if (!fs.existsSync(licensePath)) {
		problems.push("LICENSE missing (MIT for Chelsea code must ship)");
	} else {
		const licenseText = fs.readFileSync(licensePath, "utf8");
		if (!/^MIT License\s+Copyright \(c\) 2026 fox3000foxy/m.test(licenseText)) {
			problems.push(
				"LICENSE must be the MIT text with 'Copyright (c) 2026 fox3000foxy'",
			);
		}
	}
	const templatePath = path.join(root, "THIRD_PARTY_NOTICES.md");
	if (
		!fs.existsSync(templatePath) ||
		!/MIT License\s+Copyright \(c\) 2026 itsrealfortune\s+Permission is hereby granted/.test(
			fs.readFileSync(templatePath, "utf8"),
		)
	) {
		problems.push(
			"Template MIT notice missing or unexpected in THIRD_PARTY_NOTICES.md",
		);
	}
}
auditCatalogPins(problems);

// Platform gate (universal single-package layout): the one package
// is the cross-platform JavaScript shell. It must not restrict
// os/cpu/libc, must not depend on platform npm packages, must not
// define install scripts, and must not pack any native binary
// itself; the host prebuild downloads on first use from the GitHub
// `native-v1` release against the shipped native/catalog.json pins
// (validated below with the runtime loader itself).
for (const field of ["os", "cpu", "libc"]) {
	if (pkg[field] !== undefined) {
		problems.push(
			`package.json "${field}" is ${JSON.stringify(pkg[field])}, expected absent on the universal package`,
		);
	}
}
const optional = pkg.optionalDependencies || {};
for (const name of Object.keys(optional)) {
	problems.push(
		`unexpected optionalDependency in package.json: ${name} (universal layout has no platform packages)`,
	);
}
for (const script of ["preinstall", "install", "postinstall"]) {
	if (pkg.scripts && pkg.scripts[script] !== undefined) {
		problems.push(
			`package.json "${script}" script must not exist (no install scripts by design)`,
		);
	}
}
if ((pkg.files || []).some((f) => String(f).startsWith("prebuilds"))) {
	problems.push(
		'package.json "files" must not include prebuilds/ on the universal package (native binaries download on first use)',
	);
}
if (!(pkg.files || []).includes("native/catalog.json")) {
	problems.push(
		'package.json "files" must include native/catalog.json (the pinned prebuild catalog ships in the tarball)',
	);
}
if (fs.existsSync(path.join(root, "platforms"))) {
	problems.push(
		"platforms/ directory must not exist (platform npm packages were removed)",
	);
}
// Native catalog gate: the shipped pins must validate with the
// runtime loader, pin exactly the five desktop targets, and point
// at the native-v1 release. (Archive/file hashes are verified by
// scripts/build-native-assets.cjs --verify at staging/publish time;
// the prepack audit cannot recompute 160 MB of archives.)
try {
	const { loadNativeCatalog } = require("../lib/native.cjs");
	const nativeCatalog = loadNativeCatalog();
	const EXPECTED_NATIVE = {
		"linux-x64-glibc": ["linux", "x64", "glibc"],
		"linux-arm64-glibc": ["linux", "arm64", "glibc"],
		"darwin-arm64": ["darwin", "arm64", null],
		"win32-x64": ["win32", "x64", null],
		"win32-arm64": ["win32", "arm64", null],
	};
	if (nativeCatalog.tag !== "native-v1") {
		problems.push(
			`native/catalog.json download.tag is ${JSON.stringify(nativeCatalog.tag)}, expected "native-v1"`,
		);
	}
	const expectedNativeBase =
		"https://github.com/fox3000foxy/chelsea-core/releases/download/native-v1";
	if (nativeCatalog.baseUrl !== expectedNativeBase) {
		problems.push(
			`native/catalog.json download.baseUrl is ${JSON.stringify(nativeCatalog.baseUrl)}, expected ${expectedNativeBase}`,
		);
	}
	if (nativeCatalog.platforms.size !== Object.keys(EXPECTED_NATIVE).length) {
		problems.push(
			`native/catalog.json pins ${nativeCatalog.platforms.size} platforms, expected exactly ${Object.keys(EXPECTED_NATIVE).length} (native-v1 set)`,
		);
	}
	for (const [tag, [os, cpu, libc]] of Object.entries(EXPECTED_NATIVE)) {
		const pin = nativeCatalog.platforms.get(tag);
		if (!pin) {
			problems.push(`native/catalog.json missing platform ${tag}`);
			continue;
		}
		if (pin.os !== os || pin.cpu !== cpu || pin.libc !== libc)
			problems.push(
				`native/catalog.json ${tag} os/cpu/libc is ${pin.os}/${pin.cpu}/${pin.libc}, expected ${os}/${cpu}/${libc ?? "null"}`,
			);
		if (pin.asset !== `chelsea-native-${tag}.tar.gz`)
			problems.push(
				`native/catalog.json ${tag} asset is ${pin.asset}, expected chelsea-native-${tag}.tar.gz`,
			);
	}
} catch (e) {
	problems.push(
		`native/catalog.json failed validation: ${e instanceof Error ? e.message : e}`,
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
	"prepack audit OK: whitelist entries exist, ZERO .onnx weights packed (models-v1 " +
		"release distribution; shipped model catalog pins match the approved set), no unlisted " +
		"caches/symlinks under packed paths, only the seven pinned built-in embeddings " +
		"(.f32, SHA-256 verified) under embeddings/builtins/, no native binaries in the " +
		"tarball (the host prebuild downloads on first use against the validated " +
		"native/catalog.json pins), MIT code license " +
		"(LICENSE, Copyright 2026 fox3000foxy) + template MIT notice in " +
		"THIRD_PARTY_NOTICES.md + ORT notices present, universal cross-platform metadata " +
		"with no optionalDependencies/os/cpu/libc/install scripts, no runtime dependencies.",
);
