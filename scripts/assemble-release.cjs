"use strict";

/**
 * Release assembly for chelsea-core 0.1.1 (multiplatform npm layout).
 *
 * The main chelsea-core package is a cross-platform JavaScript shell and
 * carries no native binaries. Each desktop target ships as its own
 * platform package (chelsea-core-<tag>), listed as an exact-version
 * optionalDependency of the main package, so npm installs only the host
 * package. This script is the single reproducible assembly step used by
 * the publish workflow (.github/workflows/publish.yml):
 *
 *   1. verify the version and platform metadata contract (root
 *      package.json, platforms/<name>/package.json templates, and the
 *      optionalDependencies map must all agree);
 *   2. take the five staged prebuild slots from CI artifacts built for
 *      one exact commit (.github/workflows/native-distribution.yml
 *      uploads chelsea-<tag> artifacts containing prebuilds/<tag>/),
 *      audit each slot and verify its SHA256SUMS;
 *   3. stage one npm package per platform (template files plus the
 *      MIT and third-party notices from the repo root), pack it, and
 *      audit the resulting tarball file list;
 *   4. pack the main package (prepack audit runs via its prepack hook)
 *      and audit its tarball: zero ONNX weights, zero native binaries;
 *   5. write tarballs, a manifest.json and SHA256SUMS under --out.
 *
 * Modes:
 *   node scripts/assemble-release.cjs --check-only
 *   node scripts/assemble-release.cjs --artifacts-dir DIR [--out release-dist]
 *       [--commit SHA] [--run-id ID] [--source-sha SHA]
 *       [--release-sha SHA] [--native-fingerprint FP]
 *       (release mode, all five required; source and release SHAs
 *       are both recorded in manifest.json when supplied, with
 *       --commit kept as the legacy alias for the release SHA)
 *   node scripts/assemble-release.cjs --from-local-prebuilds [--out DIR]
 *       (local rehearsal only: packs whichever slots exist under the
 *       repo prebuilds/ directory, for pack-smoke and fresh-install
 *       tests; the publish workflow never uses this mode)
 *
 * Assembly runs on Linux (tar available for tarball listing audits).
 * Nothing here publishes to npm and nothing here touches model weights:
 * the five ONNX files stay GitHub release assets (models-v1) and are
 * downloaded into the per-user cache on first use.
 */

const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const auditScript = path.join(root, "scripts", "audit-artifacts.cjs");

/**
 * The five verified desktop targets (docs/distribution.md matrix). The
 * tag is the prebuild slot name from native-distribution.yml, the
 * package name is chelsea-core-<tag>, and os/cpu/libc must match the
 * template package.json exactly.
 */
const TARGETS = [
	{ tag: "linux-x64-glibc", os: "linux", cpu: "x64", libc: "glibc" },
	{ tag: "linux-arm64-glibc", os: "linux", cpu: "arm64", libc: "glibc" },
	{ tag: "darwin-arm64", os: "darwin", cpu: "arm64", libc: null },
	{ tag: "win32-x64", os: "win32", cpu: "x64", libc: null },
	{ tag: "win32-arm64", os: "win32", cpu: "arm64", libc: null },
].map((t) => ({ ...t, name: `chelsea-core-${t.tag}` }));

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
 * Load and JSON-parse the version/platform contract for the release.
 *
 * @returns {{ pkg: object, templates: Map<string, object> }} Parsed files.
 */
function loadContract() {
	const pkg = JSON.parse(
		fs.readFileSync(path.join(root, "package.json"), "utf8"),
	);
	const templates = new Map();
	for (const t of TARGETS) {
		const p = path.join(root, "platforms", t.name, "package.json");
		templates.set(
			t.name,
			fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null,
		);
	}
	return { pkg, templates };
}

/**
 * Verify root package.json, platform templates and optionalDependencies
 * all describe the same version and the same five targets.
 *
 * @param {object} pkg Root package.json.
 * @param {Map<string, object>} templates Platform template package.json.
 * @returns {string[]} Problems (empty when the contract holds).
 */
function checkContract(pkg, templates) {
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
				`main package.json must not set "${field}" (platform packages carry it)`,
			);
		}
	}
	if ((pkg.files || []).some((f) => String(f).startsWith("prebuilds"))) {
		problems.push("main package.json files must not include prebuilds/");
	}
	const optional = pkg.optionalDependencies || {};
	for (const t of TARGETS) {
		if (optional[t.name] !== pkg.version) {
			problems.push(
				`optionalDependencies["${t.name}"] is ${JSON.stringify(optional[t.name])}, expected exact "${pkg.version}"`,
			);
		}
		const tpl = templates.get(t.name);
		const tplDir = path.join(root, "platforms", t.name);
		if (!tpl) {
			problems.push(
				`missing platform template: platforms/${t.name}/package.json`,
			);
			continue;
		}
		if (tpl.name !== t.name)
			problems.push(`template name ${tpl.name}, expected ${t.name}`);
		if (tpl.version !== pkg.version)
			problems.push(
				`template ${t.name} version ${tpl.version}, expected ${pkg.version}`,
			);
		if (tpl.license !== "MIT")
			problems.push(`template ${t.name} license must be MIT`);
		if (JSON.stringify(tpl.os) !== JSON.stringify([t.os]))
			problems.push(`template ${t.name} os must be ["${t.os}"]`);
		if (JSON.stringify(tpl.cpu) !== JSON.stringify([t.cpu]))
			problems.push(`template ${t.name} cpu must be ["${t.cpu}"]`);
		const wantLibc = t.libc ? [t.libc] : undefined;
		if (JSON.stringify(tpl.libc) !== JSON.stringify(wantLibc))
			problems.push(
				`template ${t.name} libc must be ${JSON.stringify(wantLibc)}`,
			);
		const wantFiles = [`prebuilds/${t.tag}/`, "index.cjs", ...NOTICE_FILES];
		if (JSON.stringify(tpl.files) !== JSON.stringify(wantFiles))
			problems.push(
				`template ${t.name} files must be ${JSON.stringify(wantFiles)}`,
			);
		if (tpl.dependencies || tpl.optionalDependencies || tpl.devDependencies)
			problems.push(`template ${t.name} must have no dependencies`);
		for (const f of ["index.cjs", "README.md"]) {
			if (!fs.existsSync(path.join(tplDir, f)))
				problems.push(`missing template file: platforms/${t.name}/${f}`);
		}
		const indexPath = path.join(tplDir, "index.cjs");
		if (
			fs.existsSync(indexPath) &&
			!fs.readFileSync(indexPath, "utf8").includes(t.tag)
		) {
			problems.push(
				`template ${t.name} index.cjs does not mention tag ${t.tag}`,
			);
		}
	}
	for (const name of Object.keys(optional)) {
		if (!TARGETS.some((t) => t.name === name))
			problems.push(`unexpected optionalDependency: ${name}`);
	}
	for (const f of NOTICE_FILES) {
		if (!fs.existsSync(path.join(root, f)))
			problems.push(`missing notice file at repo root: ${f}`);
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
 * Audit one packed platform tarball against its target and slot files.
 *
 * @param {string} tarball Absolute tarball path.
 * @param {object} target Target entry from TARGETS.
 * @param {string[]} slotFiles Sorted relative slot file names.
 * @param {string[]} problems Audit accumulator (mutated).
 * @returns {void}
 */
function auditPlatformTarball(tarball, target, slotFiles, problems) {
	const entries = tarballEntries(tarball);
	const prefix = `package/prebuilds/${target.tag}/`;
	const packedSlot = entries
		.filter((e) => e.startsWith(prefix))
		.map((e) => e.slice(prefix.length))
		.sort();
	const wantSlot = [...slotFiles, "SHA256SUMS"].sort();
	if (JSON.stringify(packedSlot) !== JSON.stringify(wantSlot)) {
		problems.push(
			`${target.name} tarball slot files ${JSON.stringify(packedSlot)} != staged ${JSON.stringify(wantSlot)}`,
		);
	}
	for (const e of entries) {
		if (e.toLowerCase().endsWith(".onnx"))
			problems.push(`${target.name} tarball contains a weight: ${e}`);
	}
	for (const f of NOTICE_FILES) {
		if (!entries.includes(`package/${f}`))
			problems.push(`${target.name} tarball missing ${f}`);
	}
	const p = tarballPkg(tarball);
	if (p.name !== target.name || p.version !== tarballPkgVersion(tarball)) {
		problems.push(`${target.name} tarball package.json name/version mismatch`);
	}
	if (JSON.stringify(p.os) !== JSON.stringify([target.os]))
		problems.push(`${target.name} tarball os mismatch`);
	if (JSON.stringify(p.cpu) !== JSON.stringify([target.cpu]))
		problems.push(`${target.name} tarball cpu mismatch`);
	const wantLibc = target.libc ? [target.libc] : undefined;
	if (JSON.stringify(p.libc) !== JSON.stringify(wantLibc))
		problems.push(`${target.name} tarball libc mismatch`);
}

/**
 * @param {string} tarball Absolute tarball path.
 * @returns {string} Version recorded in the tarball package.json.
 */
function tarballPkgVersion(tarball) {
	return tarballPkg(tarball).version;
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
	const { pkg, templates } = loadContract();
	const problems = checkContract(pkg, templates);

	if (argv.includes("--check-only")) {
		if (problems.length) {
			console.error("release contract check FAILED:");
			for (const p of problems) console.error(`  - ${p}`);
			process.exit(1);
		}
		console.log(
			`release contract OK: chelsea-core@${pkg.version} with ${TARGETS.length} platform packages ` +
				`(${TARGETS.map((t) => t.name).join(", ")}), exact-version optionalDependencies, MIT notices present.`,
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
	const stagingDir = path.join(outDir, "staging");
	fs.rmSync(outDir, { recursive: true, force: true });
	fs.mkdirSync(tarballDir, { recursive: true });
	fs.mkdirSync(stagingDir, { recursive: true });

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
		if (!slotOf.size) {
			console.error(
				"no local prebuild slots found under prebuilds/ (run scripts/stage-prebuild.sh first)",
			);
			process.exit(1);
		}
		console.log(
			`local rehearsal mode: packing slots for ${[...slotOf.keys()].join(", ")} only`,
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
	if (auditProblems.length) {
		console.error("staged slot audit FAILED:");
		for (const p of auditProblems) console.error(`  - ${p}`);
		process.exit(1);
	}

	const packed = [];
	for (const t of TARGETS) {
		if (!slotOf.has(t.tag)) continue;
		const stage = path.join(stagingDir, t.name);
		const tplDir = path.join(root, "platforms", t.name);
		fs.mkdirSync(path.join(stage, "prebuilds", t.tag), { recursive: true });
		for (const f of ["package.json", "index.cjs", "README.md"])
			fs.copyFileSync(path.join(tplDir, f), path.join(stage, f));
		for (const f of NOTICE_FILES)
			fs.copyFileSync(path.join(root, f), path.join(stage, f));
		fs.cpSync(slotOf.get(t.tag), path.join(stage, "prebuilds", t.tag), {
			recursive: true,
		});
		// Re-audit the staged copy (catches copy surprises before packing).
		const stagedSlot = path.join(stage, "prebuilds", t.tag);
		const copyProblems = [];
		verifySlot(stagedSlot, copyProblems);
		if (copyProblems.length) {
			console.error(`staged copy audit FAILED for ${t.name}:`);
			for (const p of copyProblems) console.error(`  - ${p}`);
			process.exit(1);
		}
		const tarball = npmPack(stage, tarballDir);
		packed.push({ kind: "platform", target: t, tarball });
		console.log(`packed ${path.basename(tarball)}`);
	}

	const mainTarball = npmPack(root, tarballDir);
	packed.push({ kind: "main", tarball: mainTarball });
	console.log(`packed ${path.basename(mainTarball)}`);

	// Audit the packed tarballs themselves.
	const tarProblems = [];
	const mainEntries = tarballEntries(mainTarball);
	for (const e of mainEntries) {
		const lower = e.toLowerCase();
		if (lower.endsWith(".onnx"))
			tarProblems.push(`main tarball contains a weight: ${e}`);
		if (/\.(node|so|dll|dylib)$/.test(lower))
			tarProblems.push(`main tarball contains a native binary: ${e}`);
	}
	for (const f of NOTICE_FILES) {
		if (!mainEntries.includes(`package/${f}`))
			tarProblems.push(`main tarball missing ${f}`);
	}
	if (!mainEntries.includes("package/models/catalog.json"))
		tarProblems.push("main tarball missing models/catalog.json");
	const mainPkgInTar = tarballPkg(mainTarball);
	if (
		mainPkgInTar.name !== "chelsea-core" ||
		mainPkgInTar.version !== pkg.version
	)
		tarProblems.push("main tarball package.json name/version mismatch");
	for (const item of packed) {
		if (item.kind === "platform")
			auditPlatformTarball(
				item.tarball,
				item.target,
				slotFilesOf.get(item.target.tag),
				tarProblems,
			);
	}
	if (tarProblems.length) {
		console.error("tarball audit FAILED:");
		for (const p of tarProblems) console.error(`  - ${p}`);
		process.exit(1);
	}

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
		tarballs: packed.map((item) => ({
			name:
				item.kind === "main" ? tarballPkg(item.tarball).name : item.target.name,
			version: pkg.version,
			file: path.basename(item.tarball),
			bytes: fs.statSync(item.tarball).size,
			sha256: sha256(item.tarball),
			platformTag: item.kind === "main" ? null : item.target.tag,
		})),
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
		`assembly OK: ${manifest.tarballs.length} tarballs in ${tarballDir} (zero .onnx in all tarballs)`,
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
