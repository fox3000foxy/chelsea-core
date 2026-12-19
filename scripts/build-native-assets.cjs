"use strict";

/**
 * Build and verify the pinned native prebuild archives (native-v1).
 *
 * Takes the five staged prebuild slots produced by a successful
 * native-distribution run (CI artifacts `chelsea-<tag>` containing
 * `prebuilds/<tag>/`), audits each slot, and packs the slot files
 * (excluding the slot-local `SHA256SUMS`, which the catalog pins
 * supersede) into one deterministic `chelsea-native-<tag>.tar.gz`
 * per platform: sorted names, owner/group 0, fixed mtime, ustar
 * format, `gzip -n`. The catalog pins (archive size+SHA-256 and
 * per-file size+SHA-256) are the trust root the runtime downloader
 * in `lib/native.cjs` verifies against.
 *
 * Modes:
 *   node scripts/build-native-assets.cjs --generate-catalog \
 *       --artifacts-dir DIR --assets-out DIR [--catalog-out FILE] \
 *       [--tag native-v1] [--base-url URL] \
 *       [--source-run-id ID] [--source-sha SHA]
 *     Rebuilds every archive from the artifacts and (re)writes the
 *     catalog from the actual slot bytes. Used to stage a native
 *     release (see docs/release-models.md); the generated archives
 *     are uploaded to the GitHub release named by the catalog tag.
 *   node scripts/build-native-assets.cjs --verify \
 *       --artifacts-dir DIR [--catalog FILE] [--out DIR]
 *     Rebuilds every archive and fails closed unless each archive
 *     and every slot file hashes exactly to the shipped catalog
 *     pins. Used by .github/workflows/publish.yml before any
 *     upload-or-verify step for the native release assets.
 *
 * Nothing here recompiles native code, downloads models, or
 * publishes anything. Archive building needs GNU tar and gzip on
 * PATH (the publish workflow runs on Ubuntu).
 */

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const auditScript = path.join(root, "scripts", "audit-artifacts.cjs");

/**
 * The five desktop targets (docs/distribution.md matrix).
 *
 * @type {Array<{ tag: string, os: string, cpu: string, libc: string | null }>}
 */
const TARGETS = [
	{ tag: "linux-x64-glibc", os: "linux", cpu: "x64", libc: "glibc" },
	{ tag: "linux-arm64-glibc", os: "linux", cpu: "arm64", libc: "glibc" },
	{ tag: "darwin-arm64", os: "darwin", cpu: "arm64", libc: null },
	{ tag: "win32-x64", os: "win32", cpu: "x64", libc: null },
	{ tag: "win32-arm64", os: "win32", cpu: "arm64", libc: null },
];

/**
 * @param {string} file Absolute path.
 * @returns {string} Lowercase hex SHA-256 of the file bytes.
 */
function sha256File(file) {
	return crypto
		.createHash("sha256")
		.update(fs.readFileSync(file))
		.digest("hex");
}

/**
 * @param {string} argv Flag name to read.
 * @param {string[]} args CLI arguments.
 * @returns {string | null} Flag value, or null when absent.
 */
function flagValue(args, flag) {
	const i = args.indexOf(flag);
	return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

/**
 * Find the staged slot directory for one target under an artifacts dir.
 * Accepts the CI layout (`chelsea-<tag>/prebuilds/<tag>/`) plus flatter
 * local layouts (`prebuilds/<tag>/`, `<tag>/`).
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
 * List the flat slot files (no subdirectories, no symlinks), verify
 * the slot SHA256SUMS, and run the artifact audit.
 *
 * @param {string} slot Absolute slot directory.
 * @param {string} tag Platform tag (for messages).
 * @returns {Array<{ file: string, bytes: number, sha256: string }>} Sorted per-file pins.
 */
function auditSlot(slot, tag) {
	const res = spawnSync(process.execPath, [auditScript, slot], {
		cwd: root,
		encoding: "utf8",
	});
	if (res.status !== 0) {
		throw new Error(
			`artifact audit failed for ${tag} slot ${slot}:\n${res.stdout || ""}\n${res.stderr || ""}`,
		);
	}
	const names = fs
		.readdirSync(slot)
		.filter((n) => n !== "SHA256SUMS")
		.sort();
	const problems = [];
	for (const name of names) {
		const full = path.join(slot, name);
		const stat = fs.lstatSync(full);
		if (stat.isSymbolicLink() || !stat.isFile())
			problems.push(`non-regular entry in slot: ${name}`);
		if (name !== path.basename(name))
			problems.push(`nested entry in slot: ${name}`);
	}
	const sumsPath = path.join(slot, "SHA256SUMS");
	if (!fs.existsSync(sumsPath)) problems.push("missing SHA256SUMS in slot");
	else {
		const listed = new Map();
		for (const line of fs.readFileSync(sumsPath, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
			if (m) listed.set(m[2], m[1]);
		}
		for (const name of names) {
			const want = listed.get(name);
			if (!want) problems.push(`SHA256SUMS missing ${name}`);
			else if (sha256File(path.join(slot, name)) !== want)
				problems.push(`SHA256SUMS mismatch for ${name}`);
		}
	}
	if (!names.includes("chelsea_node.node"))
		problems.push("slot has no chelsea_node.node");
	if (problems.length) {
		throw new Error(
			`slot audit failed for ${tag}:\n  ${problems.join("\n  ")}`,
		);
	}
	return names.map((file) => ({
		file,
		bytes: fs.statSync(path.join(slot, file)).size,
		sha256: sha256File(path.join(slot, file)),
	}));
}

/**
 * Pack one slot into a deterministic tar.gz archive.
 *
 * @param {string} slot Absolute slot directory.
 * @param {string[]} files Sorted flat file names.
 * @param {string} dest Absolute archive path to write.
 * @returns {Promise<void>} Resolves when the archive is written.
 */
function packSlotDeterministic(slot, files, dest) {
	return new Promise((resolve, reject) => {
		const tar = spawn(
			"tar",
			[
				"-cf",
				"-",
				"--sort=name",
				"--owner=0",
				"--group=0",
				"--numeric-owner",
				"--mtime=@0",
				"--format=ustar",
				"-C",
				slot,
				...files,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		const gzip = spawn("gzip", ["-n", "-9"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const out = fs.createWriteStream(dest);
		let tarErr = "";
		let gzErr = "";
		tar.stderr.on("data", (d) => {
			tarErr += d;
		});
		gzip.stderr.on("data", (d) => {
			gzErr += d;
		});
		tar.on("error", reject);
		gzip.on("error", reject);
		out.on("error", reject);
		tar.stdout.pipe(gzip.stdin);
		gzip.stdout.pipe(out);
		tar.on("close", (code) => {
			if (code !== 0)
				reject(new Error(`tar failed (${code}) for ${slot}: ${tarErr}`));
		});
		gzip.on("close", (code) => {
			if (code !== 0)
				reject(new Error(`gzip failed (${code}) for ${dest}: ${gzErr}`));
		});
		out.on("finish", resolve);
	});
}

/**
 * Build every archive from the artifacts dir and collect its pins.
 *
 * @param {string} artifactsDir Base artifacts directory.
 * @param {string} outDir Directory for the built archives.
 * @returns {Promise<Map<string, { target: object, asset: string, bytes: number, sha256: string, files: Array<object>, archivePath: string }>>} Pins by tag.
 */
async function buildAll(artifactsDir, outDir) {
	fs.mkdirSync(outDir, { recursive: true });
	const built = new Map();
	for (const target of TARGETS) {
		const slot = findSlot(artifactsDir, target.tag);
		if (!slot) {
			throw new Error(
				`missing CI artifact slot for ${target.tag} under ${artifactsDir} (expected chelsea-${target.tag}/prebuilds/${target.tag}/ with chelsea_node.node)`,
			);
		}
		const files = auditSlot(slot, target.tag);
		const asset = `chelsea-native-${target.tag}.tar.gz`;
		const archivePath = path.join(outDir, asset);
		await packSlotDeterministic(
			slot,
			files.map((f) => f.file),
			archivePath,
		);
		built.set(target.tag, {
			target,
			asset,
			bytes: fs.statSync(archivePath).size,
			sha256: sha256File(archivePath),
			files,
			archivePath,
		});
		console.log(
			`built ${asset} (${fs.statSync(archivePath).size} bytes, sha256 ${sha256File(archivePath)})`,
		);
	}
	const sums = [...built.values()]
		.map((b) => `${b.sha256}  ${b.asset}`)
		.sort()
		.join("\n");
	fs.writeFileSync(path.join(outDir, "SHA256SUMS"), `${sums}\n`);
	return built;
}

/**
 * CLI entry point.
 *
 * @returns {Promise<void>} Resolves on success; exits non-zero on failure.
 */
async function main() {
	const argv = process.argv.slice(2);
	const generate = argv.includes("--generate-catalog");
	const verify = argv.includes("--verify");
	if (generate === verify) {
		console.error(
			"usage: node scripts/build-native-assets.cjs --generate-catalog --artifacts-dir DIR --assets-out DIR [--catalog-out FILE]\n" +
				"       node scripts/build-native-assets.cjs --verify --artifacts-dir DIR [--catalog FILE] [--out DIR]",
		);
		process.exit(2);
	}
	const artifactsDir = flagValue(argv, "--artifacts-dir");
	if (!artifactsDir) {
		console.error("--artifacts-dir is required");
		process.exit(2);
	}

	if (generate) {
		const assetsOut = flagValue(argv, "--assets-out");
		if (!assetsOut) {
			console.error("--assets-out is required in --generate-catalog mode");
			process.exit(2);
		}
		const catalogOut =
			flagValue(argv, "--catalog-out") ||
			path.join(root, "native", "catalog.json");
		const tag = flagValue(argv, "--tag") || "native-v1";
		const baseUrl =
			flagValue(argv, "--base-url") ||
			`https://github.com/fox3000foxy/chelsea-core/releases/download/${tag}`;
		const built = await buildAll(
			path.resolve(artifactsDir),
			path.resolve(assetsOut),
		);
		/** @type {Record<string, object>} */
		const platforms = {};
		for (const [platformTag, b] of built) {
			platforms[platformTag] = {
				os: b.target.os,
				cpu: b.target.cpu,
				libc: b.target.libc,
				asset: b.asset,
				bytes: b.bytes,
				sha256: b.sha256,
				files: b.files,
			};
		}
		const catalog = {
			schema_version: 1,
			package:
				"chelsea-core native prebuilds (native-v1 GitHub release distribution)",
			download: {
				tag,
				baseUrl,
				note: "The five chelsea-native-<tag>.tar.gz archives are NOT in the npm tarball. On first use the host archive is downloaded from this release into ~/.cache/chelsea-core/native-v1/<tag>/ (respecting $XDG_CACHE_HOME / $CHELSEA_CACHE_DIR), size+SHA-256 verified against the pins below, safely extracted (bare regular files only), and reused offline. This catalog DOES ship in npm.",
			},
			note: "Archive pins cover the .tar.gz bytes; file pins cover the extracted slot contents. Chelsea code is MIT (LICENSE); ONNX Runtime companions keep their MIT license (ORT-THIRD-PARTY-NOTICES.txt ships in the npm package). Rebuild pins only from a verified native-distribution run with scripts/build-native-assets.cjs.",
			provenance: {
				sourceRunId: flagValue(argv, "--source-run-id") || null,
				sourceSha: flagValue(argv, "--source-sha") || null,
			},
			platforms,
		};
		fs.mkdirSync(path.dirname(catalogOut), { recursive: true });
		fs.writeFileSync(catalogOut, `${JSON.stringify(catalog, null, 2)}\n`);
		console.log(`wrote catalog ${catalogOut} (tag ${tag})`);
		console.log("archives:");
		for (const b of built.values())
			console.log(`  ${b.sha256}  ${b.bytes}  ${b.asset}`);
		return;
	}

	// --verify mode
	const catalogPath =
		flagValue(argv, "--catalog") || path.join(root, "native", "catalog.json");
	const outDir = path.resolve(flagValue(argv, "--out") || "native-dist");
	const catalog = JSON.parse(
		fs.readFileSync(path.resolve(catalogPath), "utf8"),
	);
	const built = await buildAll(path.resolve(artifactsDir), outDir);
	/** @type {string[]} */
	const problems = [];
	for (const [platformTag, b] of built) {
		const pin = catalog.platforms?.[platformTag];
		if (!pin) {
			problems.push(`catalog has no platform ${platformTag}`);
			continue;
		}
		if (pin.asset !== b.asset)
			problems.push(`${platformTag}: asset ${pin.asset} != built ${b.asset}`);
		if (pin.bytes !== b.bytes)
			problems.push(
				`${platformTag}: archive bytes ${b.bytes} != catalog ${pin.bytes}`,
			);
		if (pin.sha256 !== b.sha256)
			problems.push(
				`${platformTag}: archive sha256 ${b.sha256} != catalog ${pin.sha256}`,
			);
		const catalogFiles = new Map(
			(pin.files || []).map((/** @type {object} */ f) => [
				/** @type {Record<string, unknown>} */ (f).file,
				f,
			]),
		);
		if (catalogFiles.size !== b.files.length)
			problems.push(
				`${platformTag}: catalog lists ${catalogFiles.size} files, built ${b.files.length}`,
			);
		for (const f of b.files) {
			const cf = catalogFiles.get(f.file);
			if (!cf) problems.push(`${platformTag}: catalog missing file ${f.file}`);
			else if (
				/** @type {Record<string, unknown>} */ (cf).bytes !== f.bytes ||
				/** @type {Record<string, unknown>} */ (cf).sha256 !== f.sha256
			)
				problems.push(`${platformTag}: file pin mismatch for ${f.file}`);
		}
	}
	if (problems.length) {
		console.error("native asset verification FAILED:");
		for (const p of problems) console.error(`  - ${p}`);
		process.exit(1);
	}
	console.log(
		`native asset verification OK: ${built.size} archives match ${path.basename(catalogPath)} exactly (tag ${catalog.download?.tag}).`,
	);
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : String(e));
	process.exit(1);
});
