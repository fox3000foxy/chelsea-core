"use strict";

/**
 * Release assembly for chelsea-core (universal single-package layout).
 *
 * The one `chelsea-core` npm package is a cross-platform JavaScript
 * shell: it carries no native binaries and no platform packages.
 * Model weights and the host native prebuild are GitHub release
 * assets (`models-v1`, `native-v1`) downloaded on first use against
 * the pinned catalogs shipped in the tarball. This script is the
 * single reproducible assembly step used by the publish workflow
 * (.github/workflows/publish.yml):
 *
 *   1. verify the universal-package contract (root package.json is
 *      MIT, cross-platform, has no optionalDependencies, ships
 *      native/catalog.json and packs no prebuilds/; the native and
 *      model catalogs load and pin the expected targets);
 *   2. in release mode, take the five staged prebuild slots from CI
 *      artifacts built for one exact commit (.github/workflows/
 *      native-distribution.yml uploads chelsea-<tag> artifacts
 *      containing prebuilds/<tag>/), audit each slot, verify its
 *      SHA256SUMS, and verify every slot file against the shipped
 *      native catalog pins;
 *   3. pack the single main tarball (prepack audit runs via its
 *      prepack hook) and audit it: zero ONNX weights, zero native
 *      binaries, both catalogs and all notices present;
 *   4. write the tarball, manifest.json, and SHA256SUMS under --out.
 *
 * Modes:
 *   node scripts/assemble-release.cjs --check-only
 *   node scripts/assemble-release.cjs --artifacts-dir DIR [--out release-dist]
 *       [--commit SHA] [--run-id ID] [--source-sha SHA]
 *       [--release-sha SHA] [--native-fingerprint FP]
 *       (release mode, all five slots required; source and release
 *       SHAs are both recorded in manifest.json when supplied, with
 *       --commit kept as the legacy alias for the release SHA)
 *   node scripts/assemble-release.cjs --from-local-prebuilds [--out DIR]
 *       (local rehearsal only: packs the main tarball and audits
 *       whichever slots exist under the repo prebuilds/ directory;
 *       the publish workflow never uses this mode)
 *
 * Assembly runs on Linux (tar available for tarball listing audits).
 * Nothing here publishes to npm and nothing here touches model
 * weights or native binaries beyond auditing the staged slots.
 */

const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const auditScript = path.join(root, "scripts", "audit-artifacts.cjs");

/**
 * The five verified desktop targets (docs/distribution.md matrix).
 * Tags must match native/catalog.json exactly.
 */
const TARGETS = [
	{ tag: "linux-x64-glibc", os: "linux", cpu: "x64", libc: "glibc" },
	{ tag: "linux-arm64-glibc", os: "linux", cpu: "arm64", libc: "glibc" },
	{ tag: "darwin-arm64", os: "darwin", cpu: "arm64", libc: null },
	{ tag: "win32-x64", os: "win32", cpu: "x64", libc: null },
	{ tag: "win32-arm64", os: "win32", cpu: "arm64", libc: null },
];

const NOTICE_FILES = [
	"LICENSE",
	"CREDITS.md",
	"THIRD_PARTY_NOTICES.md",
	"ORT-THIRD-PARTY-NOTICES.txt",
];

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

/**
 * Recursively list files under a directory (symlinks listed, not followed).
 *
 * @param {string} dir Directory to walk.
 * @param {string[]} [out] Accumulator.
 * @returns {string[]} Absolute file paths.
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
 * Verify a staged slot has no symlinks, no weight-like files, and a
 * SHA256SUMS that exactly covers its files.
 *
 * @param {string} slot Absolute slot directory.
 * @param {string[]} problems Audit accumulator (mutated).
 * @returns {string[]} Sorted relative file names (excluding SHA256SUMS).
 */
function verifySlot(slot, problems) {
	const files = walk(slot);
	const rels = [];
	for (const file of files) {
		const rel = path.relative(slot, file).split(path.sep).join("/");
		if (fs.lstatSync(file).isSymbolicLink()) {
			problems.push(`symlink in staged slot: ${rel} (${slot})`);
			continue;
		}
		if (path.basename(file) === "SHA256SUMS") continue;
		if (path.extname(file).toLowerCase() === ".onnx") {
			problems.push(`model weight in staged slot: ${rel} (${slot})`);
			continue;
		}
		rels.push(rel);
	}
	const sumsPath = path.join(slot, "SHA256SUMS");
	if (!fs.existsSync(sumsPath)) {
		problems.push(`missing SHA256SUMS in staged slot: ${slot}`);
		return rels.sort();
	}
	const listed = new Map();
	for (const line of fs.readFileSync(sumsPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
		if (!m) problems.push(`malformed SHA256SUMS line in ${slot}: ${line}`);
		else listed.set(m[2], m[1]);
	}
	for (const rel of rels) {
		const want = listed.get(rel);
		if (!want) problems.push(`SHA256SUMS missing entry ${rel} in ${slot}`);
		else if (sha256(path.join(slot, rel)) !== want)
			problems.push(`SHA256SUMS mismatch for ${rel} in ${slot}`);
	}
	for (const rel of listed.keys()) {
		if (!rels.includes(rel))
			problems.push(`SHA256SUMS lists absent file ${rel} in ${slot}`);
	}
	if (!rels.some((r) => path.basename(r) === "chelsea_node.node")) {
		problems.push(`staged slot has no chelsea_node.node: ${slot}`);
	}
	return rels.sort();
}

/**
 * Run scripts/audit-artifacts.cjs on a slot directory.
 *
 * @param {string} slot Absolute slot directory.
 * @returns {void}
 */
function runArtifactAudit(slot) {
	execFileSync(process.execPath, [auditScript, slot], {
		cwd: root,
		stdio: "pipe",
	});
}

/**
 * Load and JSON-parse the root package.json.
 *
 * @returns {object} Parsed package.json.
 */
function loadPkg() {
	return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
}

/**
 * Verify the universal-package contract in the root package.json and
 * both shipped catalogs.
 *
 * @param {object} pkg Root package.json.
 * @returns {string[]} Problems (empty when the contract holds).
 */
function checkContract(pkg) {
	const problems = [];
	if (!/^\d+\.\d+\.\d+$/.test(String(pkg.version || ""))) {
		problems.push(`package.json version is not x.y.z: ${pkg.version}`);
	}
	if (pkg.license !== "MIT") {
		problems.push(`package.json license must be MIT, got ${pkg.license}`);
	}
	for (const field of ["os", "cpu", "libc"]) {
		if (pkg[field] !== undefined) {
			problems.push(
				`package.json must not set "${field}" (the universal package runs on every supported host; the catalog selects the prebuild)`,
			);
		}
	}
	if (
		pkg.optionalDependencies &&
		Object.keys(pkg.optionalDependencies).length > 0
	) {
		problems.push(
			`package.json must have no optionalDependencies in the universal layout (found: ${Object.keys(pkg.optionalDependencies).join(", ")})`,
		);
	}
	const files = pkg.files || [];
	if (!files.includes("native/catalog.json")) {
		problems.push('package.json "files" must include native/catalog.json');
	}
	if (files.some((f) => String(f).startsWith("prebuilds"))) {
		problems.push(
			'package.json "files" must not include prebuilds/ (native binaries ship as GitHub release assets, never in npm)',
		);
	}
	for (const script of ["preinstall", "install", "postinstall"]) {
		if (pkg.scripts && pkg.scripts[script] !== undefined) {
			problems.push(
				`package.json must not define an "${script}" script (no install scripts by design)`,
			);
		}
	}
	// Native catalog: exactly the five targets, pins well-formed.
	try {
		const { loadNativeCatalog } = require("../lib/native.cjs");
		const catalog = loadNativeCatalog();
		for (const t of TARGETS) {
			const pin = catalog.platforms.get(t.tag);
			if (!pin) {
				problems.push(`native/catalog.json missing platform ${t.tag}`);
				continue;
			}
			if (pin.os !== t.os || pin.cpu !== t.cpu || pin.libc !== t.libc)
				problems.push(
					`native/catalog.json ${t.tag} os/cpu/libc mismatch (${pin.os}/${pin.cpu}/${pin.libc})`,
				);
			if (pin.asset !== `chelsea-native-${t.tag}.tar.gz`)
				problems.push(
					`native/catalog.json ${t.tag} asset must be chelsea-native-${t.tag}.tar.gz, got ${pin.asset}`,
				);
		}
		if (catalog.platforms.size !== TARGETS.length) {
			problems.push(
				`native/catalog.json must pin exactly ${TARGETS.length} platforms, got ${catalog.platforms.size}`,
			);
		}
	} catch (e) {
		problems.push(
			`native/catalog.json failed validation: ${e instanceof Error ? e.message : e}`,
		);
	}
	// Model catalog still loads (pins audited by prepack-audit).
	try {
		const { loadCatalog } = require("../lib/models.cjs");
		loadCatalog();
	} catch (e) {
		problems.push(
			`models/catalog.json failed validation: ${e instanceof Error ? e.message : e}`,
		);
	}
	for (const f of NOTICE_FILES) {
		if (!fs.existsSync(path.join(root, f)))
			problems.push(`missing notice file at repo root: ${f}`);
	}
	if (fs.existsSync(path.join(root, "platforms"))) {
		problems.push(
			"platforms/ directory must not exist in the universal layout (platform npm packages are removed)",
		);
	}
	return problems;
}

/**
 * Find the staged slot directory for one target under an artifacts dir.
 * Accepts the layout produced by actions/download-artifact for the
 * native-distribution workflow (chelsea-<tag>/prebuilds/<tag>/), plus
 * flatter layouts for local rehearsals.
 *
 * @param {string} artifactsDir Base directory holding CI artifacts.
 * @param {string} tag Platform tag.
 * @returns {string | null} Slot directory, or null when absent.
 */
function findSlot(artifactsDir, tag) {
	const candidates = [
		path.join(artifactsDir, `chelsea-${tag}`, "prebuilds", tag),
		path.join(artifactsDir, "prebuilds", tag),
		path.join(artifactsDir, tag),
		path.join(artifactsDir, `chelsea-${tag}`),
	];
	for (const c of candidates) {
		if (
			fs.existsSync(c) &&
			fs.statSync(c).isDirectory() &&
			fs.existsSync(path.join(c, "chelsea_node.node"))
		)
			return c;
	}
	return null;
}

/**
 * Verify one slot's files against the shipped native catalog pins.
 *
 * @param {string} tag Platform tag.
 * @param {string[]} slotFiles Sorted relative slot file names.
 * @param {string} slot Absolute slot directory.
 * @param {Map<string, object>} platforms Native catalog platforms.
 * @param {string[]} problems Audit accumulator (mutated).
 * @returns {void}
 */
function verifySlotAgainstCatalog(tag, slotFiles, slot, platforms, problems) {
	const pin = platforms.get(tag);
	if (!pin) {
		problems.push(`native catalog has no platform ${tag}`);
		return;
	}
	const pinFiles = pin.files.map((f) => f.file).sort();
	if (JSON.stringify(slotFiles) !== JSON.stringify(pinFiles)) {
		problems.push(
			`${tag} slot files ${JSON.stringify(slotFiles)} != catalog files ${JSON.stringify(pinFiles)}`,
		);
		return;
	}
	for (const f of pin.files) {
		const full = path.join(slot, f.file);
		const size = fs.statSync(full).size;
		if (size !== f.bytes)
			problems.push(`${tag}/${f.file} size ${size} != catalog ${f.bytes}`);
		else if (sha256(full) !== f.sha256)
			problems.push(`${tag}/${f.file} sha256 != catalog pin`);
	}
}

/**
 * Pack a package directory with npm pack and return the tarball path.
 *
 * @param {string} cwd Package directory to pack.
 * @param {string} destDir Pack destination directory.
 * @returns {string} Absolute tarball path.
 */
function npmPack(cwd, destDir) {
	const res = spawnSync(
		"npm",
		["pack", "--pack-destination", destDir, "--json"],
		{ cwd, encoding: "utf8" },
	);
	if (res.status !== 0) {
		throw new Error(
			`npm pack failed in ${cwd}:\n${res.stdout || ""}\n${res.stderr || ""}`,
		);
	}
	const start = res.stdout.indexOf("[");
	const packed = JSON.parse(res.stdout.slice(start));
	return path.join(destDir, packed[0].filename);
}

/**
 * List entries of a tarball (package/<path> form).
 *
 * @param {string} tarball Absolute tarball path.
 * @returns {string[]} Entry names.
 */
function tarballEntries(tarball) {
	return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
		.split("\n")
		.filter(Boolean);
}

/**
 * Read package.json from a packed tarball.
 *
 * @param {string} tarball Absolute tarball path.
 * @returns {object} Parsed package.json from the tarball.
 */
function tarballPkg(tarball) {
	const out = execFileSync("tar", ["-xzOf", tarball, "package/package.json"], {
		encoding: "utf8",
	});
	return JSON.parse(out);
}

/**
 * @param {string[]} argv CLI arguments.
 * @param {string} flag Flag name to read.
 * @returns {string | null} Flag value, or null when absent.
 */
function flagValue(argv, flag) {
	const i = argv.indexOf(flag);
	return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

/**
 * @returns {string} Short git HEAD sha, or "unknown" outside a checkout.
 */
function gitHead() {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
	} catch {
		return "unknown";
	}
}

function main() {
	const argv = process.argv.slice(2);
	const pkg = loadPkg();
	const problems = checkContract(pkg);

	if (argv.includes("--check-only")) {
		if (problems.length) {
			console.error("release contract check FAILED:");
			for (const p of problems) console.error(`  - ${p}`);
			process.exit(1);
		}
		console.log(
			`release contract OK: chelsea-core@${pkg.version} universal single package ` +
				`(no optionalDependencies, no os/cpu/libc, no install scripts), ` +
				`native/catalog.json pins ${TARGETS.length} platforms, MIT notices present.`,
		);
		return;
	}

	const artifactsDir = flagValue(argv, "--artifacts-dir");
	const releaseSha =
		flagValue(argv, "--release-sha") ||
		flagValue(argv, "--commit") ||
		gitHead();
	const sourceSha = flagValue(argv, "--source-sha") || null;
	const sourceRunId =
		flagValue(argv, "--run-id") || flagValue(argv, "--source-run-id") || null;
	const nativeFingerprint = flagValue(argv, "--native-fingerprint") || null;
	const localMode = argv.includes("--from-local-prebuilds");
	if (!artifactsDir && !localMode) {
		console.error(
			"usage: node scripts/assemble-release.cjs --check-only\n" +
				"       node scripts/assemble-release.cjs --artifacts-dir DIR [--out DIR]\n" +
				"       node scripts/assemble-release.cjs --from-local-prebuilds [--out DIR]",
		);
		process.exit(problems.length ? 1 : 2);
	}
	if (problems.length) {
		console.error("release contract check FAILED:");
		for (const p of problems) console.error(`  - ${p}`);
		process.exit(1);
	}

	const outArg = flagValue(argv, "--out") || "release-dist";
	const outDir = path.resolve(outArg);
	if (outDir === root || outDir === path.parse(outDir).root) {
		console.error(`refusing unsafe --out directory: ${outDir}`);
		process.exit(2);
	}
	const tarballDir = path.join(outDir, "tarballs");
	fs.rmSync(outDir, { recursive: true, force: true });
	fs.mkdirSync(tarballDir, { recursive: true });

	const slotOf = new Map();
	if (artifactsDir) {
		const base = path.resolve(artifactsDir);
		for (const t of TARGETS) {
			const slot = findSlot(base, t.tag);
			if (!slot) {
				console.error(
					`missing CI artifact slot for ${t.tag} under ${base} ` +
						`(expected chelsea-${t.tag}/prebuilds/${t.tag}/ with chelsea_node.node)`,
				);
				process.exit(1);
			}
			slotOf.set(t.tag, slot);
		}
	} else {
		for (const t of TARGETS) {
			const slot = path.join(root, "prebuilds", t.tag);
			if (fs.existsSync(path.join(slot, "chelsea_node.node")))
				slotOf.set(t.tag, slot);
		}
		console.log(
			`local rehearsal mode: auditing local slots for ${[...slotOf.keys()].join(", ") || "(none)"} only (catalog pin match is only enforced in release mode)`,
		);
	}

	const auditProblems = [];
	const slotFilesOf = new Map();
	for (const [tag, slot] of slotOf) {
		slotFilesOf.set(tag, verifySlot(slot, auditProblems));
		try {
			runArtifactAudit(slot);
		} catch (e) {
			auditProblems.push(
				`audit-artifacts failed for ${tag}: ${e instanceof Error ? e.message : e}`,
			);
		}
	}
	if (artifactsDir) {
		// Release mode: staged bytes must equal the shipped catalog pins.
		const { loadNativeCatalog } = require("../lib/native.cjs");
		const catalog = loadNativeCatalog();
		for (const [tag, slot] of slotOf) {
			verifySlotAgainstCatalog(
				tag,
				slotFilesOf.get(tag),
				slot,
				catalog.platforms,
				auditProblems,
			);
		}
	}
	if (auditProblems.length) {
		console.error("staged slot audit FAILED:");
		for (const p of auditProblems) console.error(`  - ${p}`);
		process.exit(1);
	}

	const mainTarball = npmPack(root, tarballDir);
	console.log(`packed ${path.basename(mainTarball)}`);

	// Audit the packed tarball itself.
	const tarProblems = [];
	const mainEntries = tarballEntries(mainTarball);
	for (const e of mainEntries) {
		const lower = e.toLowerCase();
		if (lower.endsWith(".onnx"))
			tarProblems.push(`main tarball contains a weight: ${e}`);
		if (/\.(node|so|dll|dylib)$/.test(lower))
			tarProblems.push(`main tarball contains a native binary: ${e}`);
		if (e.startsWith("package/prebuilds/"))
			tarProblems.push(`main tarball contains a prebuild slot: ${e}`);
		if (e.startsWith("package/platforms/"))
			tarProblems.push(`main tarball contains a platform package: ${e}`);
	}
	for (const f of NOTICE_FILES) {
		if (!mainEntries.includes(`package/${f}`))
			tarProblems.push(`main tarball missing ${f}`);
	}
	if (!mainEntries.includes("package/models/catalog.json"))
		tarProblems.push("main tarball missing models/catalog.json");
	if (!mainEntries.includes("package/native/catalog.json"))
		tarProblems.push("main tarball missing native/catalog.json");
	if (!mainEntries.includes("package/lib/native.cjs"))
		tarProblems.push("main tarball missing lib/native.cjs");
	if (!mainEntries.includes("package/lib/download-native.cjs"))
		tarProblems.push("main tarball missing lib/download-native.cjs");
	const mainPkgInTar = tarballPkg(mainTarball);
	if (
		mainPkgInTar.name !== "chelsea-core" ||
		mainPkgInTar.version !== pkg.version
	)
		tarProblems.push("main tarball package.json name/version mismatch");
	if (
		mainPkgInTar.optionalDependencies &&
		Object.keys(mainPkgInTar.optionalDependencies).length > 0
	)
		tarProblems.push("main tarball package.json has optionalDependencies");
	if (tarProblems.length) {
		console.error("tarball audit FAILED:");
		for (const p of tarProblems) console.error(`  - ${p}`);
		process.exit(1);
	}

	const nativeCatalogPath = path.join(root, "native", "catalog.json");
	const manifest = {
		package: "chelsea-core",
		version: pkg.version,
		mode: artifactsDir ? "ci-artifacts" : "from-local-prebuilds",
		// commit is the legacy name for the release SHA. sourceSha and
		// sourceRunId identify the verified native-distribution run
		// whose artifacts were reused (its head may be an ancestor of
		// the release commit for packaging-only changes); both SHAs
		// and the native fingerprint are recorded for audit.
		commit: releaseSha,
		releaseSha,
		sourceSha,
		sourceRunId,
		nativeFingerprint,
		ciRunId: sourceRunId,
		artifactsDir: artifactsDir ? path.resolve(artifactsDir) : null,
		nativeTag: "native-v1",
		nativeCatalogSha256: sha256(nativeCatalogPath),
		slots: [...slotOf.keys()].sort(),
		tarballs: [
			{
				name: "chelsea-core",
				version: pkg.version,
				file: path.basename(mainTarball),
				bytes: fs.statSync(mainTarball).size,
				sha256: sha256(mainTarball),
				platformTag: null,
			},
		],
	};
	fs.writeFileSync(
		path.join(outDir, "manifest.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	const sums = manifest.tarballs
		.map((t) => `${t.sha256}  ${t.file}`)
		.sort()
		.join("\n");
	fs.writeFileSync(path.join(outDir, "SHA256SUMS"), `${sums}\n`);
	console.log(
		`assembly OK: 1 tarball in ${tarballDir} (zero .onnx, zero native binaries in the tarball; native pins in native/catalog.json)`,
	);
	console.log(
		`release ${releaseSha}` +
			(sourceSha
				? ` from source ${sourceSha} (run ${sourceRunId || "unknown"}${nativeFingerprint ? `, native fingerprint ${nativeFingerprint}` : ""})`
				: ""),
	);
	for (const t of manifest.tarballs)
		console.log(`  ${t.sha256}  ${t.file} (${t.bytes} bytes)`);
}

main();
