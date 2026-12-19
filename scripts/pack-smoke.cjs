"use strict";

/**
 * npm pack / install smoke test for chelsea-core (universal package).
 *
 * Packs the single universal tarball into $TMPDIR, installs it into
 * a scratch directory under $TMPDIR (no registry), then loads the
 * installed copy and verifies the distribution contract end to end:
 *
 *   1. the tarball contains ZERO `.onnx` weights and ZERO native
 *      binaries (model + native catalogs and license texts only);
 *   2. cold-cache first use: the installed package downloads the
 *      five pinned models from a loopback fixture server (the staged
 *      `models/*.onnx` in this repo, standing in for the GitHub
 *      release `models-v1`) AND the pinned native prebuild archive
 *      from a loopback fixture built from the locally staged slot
 *      `prebuilds/<host-tag>/` (standing in for the GitHub release
 *      `native-v1`), verifies both, and runs inference through BOTH
 *      the sync (child downloaders) and async APIs;
 *   3. offline reuse: with both base URLs pointed at a dead port, a
 *      second handle resolves from the verified caches, no network;
 *   4. explicit override: `$CHELSEA_TEST_MODELS`, when set, is used
 *      exactly as given for models; the native addon still resolves
 *      from the verified cache, and `$CHELSEA_ADDON` (when set by the
 *      caller) bypasses the native download entirely.
 *
 * The native fixture slot defaults to `prebuilds/<host-tag>/` in
 * this repo; set `$CHELSEA_NATIVE_SLOT` to point at another staged
 * slot directory. The fixture servers run in THIS process; the
 * probe is a child process, so the blocking child downloaders
 * cannot starve them (unlike a same-process server).
 *
 * Usage:
 *   CHELSEA_TEST_MODELS=/path/to/models node scripts/pack-smoke.cjs
 */

const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const root = path.join(__dirname, "..");
const tmpRoot = process.env.TMPDIR || "/tmp/opencode";
const scratch = path.join(tmpRoot, `chelsea-pack-smoke-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });

/**
 * Run a command synchronously and return stdout.
 *
 * @param {string} cmd Executable name/path.
 * @param {string[]} args Arguments.
 * @param {{ cwd?: string, env?: object }} [opts] Working directory/env.
 * @returns {string} Captured stdout (utf8).
 */
function run(cmd, args, opts = {}) {
	return execFileSync(cmd, args, {
		cwd: opts.cwd || root,
		env: { ...process.env, ...(opts.env || {}) },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/**
 * Async run variant (probe step): the parent hosts the fixture
 * servers, so its event loop must stay free while the probe's sync
 * downloaders fetch models and the native archive.
 *
 * @param {string} cmd Executable name/path.
 * @param {string[]} args Arguments.
 * @param {{ cwd?: string, env?: object }} [opts] Working directory/env.
 * @returns {Promise<string>} Captured stdout (utf8); rejects on non-zero exit.
 */
function runAsync(cmd, args, opts = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd || root,
			env: { ...process.env, ...(opts.env || {}) },
			stdio: ["ignore", "pipe", "inherit"],
		});
		/** @type {Buffer[]} */
		const out = [];
		child.stdout.on("data", (chunk) => {
			out.push(chunk);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
			else
				reject(
					new Error(
						`${cmd} exited with code ${code}:\n${Buffer.concat(out).toString("utf8")}`,
					),
				);
		});
	});
}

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
 * Pack a slot directory into a deterministic tar.gz (same flags as
 * scripts/build-native-assets.cjs).
 *
 * @param {string} slot Absolute slot directory.
 * @param {string[]} files Sorted flat file names.
 * @param {string} dest Absolute archive path.
 * @returns {Promise<void>} Resolves when written.
 */
function packSlot(slot, files, dest) {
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
		tar.on("error", reject);
		gzip.on("error", reject);
		out.on("error", reject);
		tar.stdout.pipe(gzip.stdin);
		gzip.stdout.pipe(out);
		out.on("finish", resolve);
	});
}

/**
 * Start one loopback server for both fixture trees:
 * `/models-v1/<file>.onnx` from this repo's staged models and
 * `/native-v1-fixture/<asset>` from the scratch native fixture.
 *
 * @param {string} nativeFixtureDir Directory holding the fixture archive.
 * @returns {Promise<{ modelsBaseUrl: string, nativeBaseUrl: string, close: () => Promise<void> }>} Server handle.
 */
function startFixtureServer(nativeFixtureDir) {
	const modelsDir = path.join(root, "models");
	const server = http.createServer((req, res) => {
		const parts = new URL(req.url || "/", "http://127.0.0.1").pathname
			.split("/")
			.filter(Boolean);
		if (parts.length !== 2) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		const [tag, file] = parts;
		let dir = null;
		if (tag === "models-v1" && file.endsWith(".onnx")) dir = modelsDir;
		else if (tag === "native-v1-fixture") dir = nativeFixtureDir;
		if (!dir || file !== path.basename(file)) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		const full = path.join(dir, file);
		if (!fs.existsSync(full)) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-length": String(fs.statSync(full).size),
		});
		fs.createReadStream(full).pipe(res);
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = /** @type {{ port: number }} */ (server.address());
			resolve({
				modelsBaseUrl: `http://127.0.0.1:${port}/models-v1`,
				nativeBaseUrl: `http://127.0.0.1:${port}/native-v1-fixture`,
				close: () =>
					new Promise((done) => {
						server.close(() => done());
						if (typeof server.closeAllConnections === "function") {
							server.closeAllConnections();
						}
					}),
			});
		});
	});
}

(async () => {
	console.log(`scratch: ${scratch}`);
	const platArch = `${process.platform}-${process.arch}`;
	const hostTag = process.platform === "linux" ? `${platArch}-glibc` : platArch;
	const [hostOs, hostCpu, hostLibc] = hostTag.split("-");

	// Native fixture: pack the locally staged slot into one archive
	// and write a fixture native catalog pinning it (host tag only).
	const slot =
		process.env.CHELSEA_NATIVE_SLOT || path.join(root, "prebuilds", hostTag);
	if (!fs.existsSync(path.join(slot, "chelsea_node.node"))) {
		throw new Error(
			`no staged native slot for ${hostTag} at ${slot}. Stage one first ` +
				"(scripts/stage-prebuild.sh) or set CHELSEA_NATIVE_SLOT=<slot-dir>.",
		);
	}
	const slotFiles = fs
		.readdirSync(slot)
		.filter((n) => n !== "SHA256SUMS")
		.sort();
	const nativeFixtureDir = path.join(scratch, "native-fixture");
	fs.mkdirSync(nativeFixtureDir, { recursive: true });
	const asset = `chelsea-native-${hostTag}.tar.gz`;
	const archivePath = path.join(nativeFixtureDir, asset);
	await packSlot(slot, slotFiles, archivePath);
	const fixtureCatalog = {
		schema_version: 1,
		download: { tag: "native-v1-fixture", baseUrl: "" },
		platforms: {
			[hostTag]: {
				os: hostOs,
				cpu: hostCpu,
				libc: hostLibc || null,
				asset,
				bytes: fs.statSync(archivePath).size,
				sha256: sha256File(archivePath),
				files: slotFiles.map((file) => ({
					file,
					bytes: fs.statSync(path.join(slot, file)).size,
					sha256: sha256File(path.join(slot, file)),
				})),
			},
		},
	};
	const fixtureCatalogPath = path.join(scratch, "native-fixture-catalog.json");
	fs.writeFileSync(fixtureCatalogPath, JSON.stringify(fixtureCatalog));
	console.log(`native fixture: ${asset} from slot ${slot}`);

	const fixture = await startFixtureServer(nativeFixtureDir);
	try {
		// 1. Pack (runs the prepack audit first).
		const packOut = run("npm", [
			"pack",
			"--pack-destination",
			scratch,
			"--json",
		]);
		const packed = JSON.parse(packOut.slice(packOut.indexOf("[")));
		const tarball = path.join(scratch, packed[0].filename);
		console.log(
			`packed: ${packed[0].filename} (${packed[0].size} bytes, ${packed[0].files.length} files)`,
		);

		// 2. Audit the actual tarball listing: ZERO weights, ZERO native
		// binaries, both catalogs and license texts present.
		const listing = run("tar", ["-tzf", tarball]).split("\n").filter(Boolean);
		const forbidden = [];
		const BUILTIN_IDS = [
			"skye",
			"sebastien",
			"axel",
			"harper",
			"quinn",
			"justus",
			"solara",
		];
		for (const entry of listing) {
			const base = path.basename(entry).toLowerCase();
			if (base.endsWith(".onnx"))
				forbidden.push(`weight in tarball (models-v1 split): ${entry}`);
			if (/\.(npy|npz|pt|pth|safetensors|weights)$/.test(base))
				forbidden.push(entry);
			if (base.endsWith(".f32")) {
				const id = base.slice(0, -4);
				if (
					!BUILTIN_IDS.includes(id) ||
					entry !== `package/embeddings/builtins/${id}.f32`
				)
					forbidden.push(entry);
			}
			if (base.includes("fortune") || base.includes("flamingo"))
				forbidden.push(entry);
			if (entry.includes("node_modules/") || entry.includes("__pycache__/"))
				forbidden.push(entry);
			if (entry.includes("deps/") || entry.includes("build/")) {
				forbidden.push(entry);
			}
			// Universal layout: the tarball is a JS shell. Native binaries
			// and platform packages never enter it.
			if (entry.startsWith("package/prebuilds/"))
				forbidden.push(`native prebuild in tarball: ${entry}`);
			if (entry.startsWith("package/platforms/"))
				forbidden.push(`platform package in tarball: ${entry}`);
			if (/\.(node|so|dll|dylib)$/.test(base))
				forbidden.push(`native binary in tarball: ${entry}`);
			if (entry.includes(".part-")) forbidden.push(entry);
		}
		for (const id of BUILTIN_IDS) {
			const entry = `package/embeddings/builtins/${id}.f32`;
			if (!listing.includes(entry)) forbidden.push(`missing built-in ${entry}`);
		}
		for (const entry of [
			"package/models/catalog.json",
			"package/models/LICENSES.md",
			"package/models/SHA256SUMS",
			"package/models/licenses/Apache-2.0.txt",
			"package/models/licenses/BSD-2-Clause-torchaudio.txt",
			"package/native/catalog.json",
			"package/lib/native.cjs",
			"package/lib/download-native.cjs",
			"package/LICENSE",
			"package/CREDITS.md",
			"package/THIRD_PARTY_NOTICES.md",
			"package/ORT-THIRD-PARTY-NOTICES.txt",
		]) {
			if (!listing.includes(entry)) forbidden.push(`missing ${entry}`);
		}
		if (forbidden.length) {
			throw new Error(`tarball audit FAILED:\n  ${forbidden.join("\n  ")}`);
		}
		console.log(
			`tarball audit OK (${listing.length} entries, zero .onnx, zero native binaries, native catalog present)`,
		);

		// 3. Install the tarball into a scratch project (offline, no scripts).
		const project = path.join(scratch, "project");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(
			path.join(project, "package.json"),
			JSON.stringify({ name: "smoke", version: "0.0.0", private: true }),
		);
		run(
			"npm",
			[
				"install",
				tarball,
				"--ignore-scripts",
				"--no-audit",
				"--no-fund",
				"--no-progress",
			],
			{
				cwd: project,
				env: { npm_config_cache: path.join(scratch, "npm-cache") },
			},
		);
		console.log("install OK");

		// 4. Cold-cache probe against the installed copy. A fresh
		// XDG_CACHE_HOME inside scratch proves first-use downloads of
		// BOTH models and the native prebuild into the per-user cache.
		const models = process.env.CHELSEA_TEST_MODELS;
		const cacheHome = path.join(scratch, "xdg-cache");
		const probe = `
    const pkg = require('chelsea-core');
    const assert = require('node:assert/strict');
    const path = require('node:path');
    assert.equal(typeof pkg.Chelsea, 'function');
    assert.equal(typeof pkg.ChelseaSync, 'function');
    assert.equal(typeof pkg.ChelseaError, 'function');
    assert.equal(typeof pkg.ensureModelsDownloaded, 'function');
    assert.equal(typeof pkg.ensureModelsDownloadedSync, 'function');
    assert.equal(typeof pkg.ensureNativeDownloaded, 'function');
    assert.equal(typeof pkg.ensureNativeDownloadedSync, 'function');
    const builtins = pkg.listBuiltinEmbeddings();
    assert.deepEqual(builtins.map((b) => b.id), ['skye', 'sebastien', 'axel', 'harper', 'quinn', 'justus', 'solara']);
    for (const b of builtins) {
      const loaded = pkg.loadBuiltinEmbedding(b.id);
      assert.equal(loaded.sha256, b.sha256);
      assert.equal(loaded.values.length, 256);
    }
    const cacheHome = process.env.XDG_CACHE_HOME;
    assert.ok(cacheHome, 'XDG_CACHE_HOME set by pack-smoke');
    const expectedModelsCache = path.join(cacheHome, 'chelsea-core', 'models-v1');
    const expectedNativeCache = path.join(cacheHome, 'chelsea-core', 'native-v1-fixture', process.env.CHELSEA_SMOKE_HOST_TAG);
    const nativeOptions = { nativeCatalog: process.env.CHELSEA_NATIVE_FIXTURE_CATALOG, nativeBaseUrl: process.env.CHELSEA_NATIVE_BASE_URL, silent: true };
    (async () => {
      const skye = pkg.loadBuiltinEmbedding('skye').values;
      // Phase 1 (cold caches): ChelseaSync downloads the native
      // prebuild (child) and the models (child) on first use.
      const s = new pkg.ChelseaSync(skye, nativeOptions);
      try {
        assert.equal(s.modelsPath, expectedModelsCache, 'sync cold models path: ' + s.modelsPath);
        assert.equal(s.addonPath, path.join(expectedNativeCache, 'chelsea_node.node'), 'sync cold addon path: ' + s.addonPath);
        const y = s.process(new Float32Array(960));
        assert.equal(y.every(Number.isFinite), true);
      } finally { s.close(); }
      console.log('cold-cache sync download (native + models) + inference OK');
      // Local-only lookups now resolve from the verified cache.
      assert.equal(pkg.getEmbeddingDim(nativeOptions), 256);
      assert.equal((pkg.getAbiVersion(nativeOptions) >> 16) & 0xff, 1);
      assert.equal(pkg.resolveAddonPath(nativeOptions), path.join(expectedNativeCache, 'chelsea_node.node'));
      // Phase 2 (offline reuse): dead base URLs, verified caches win.
      process.env.CHELSEA_MODELS_BASE_URL = 'http://127.0.0.1:1/models-v1';
      const v = await pkg.Chelsea.create(skye, { nativeCatalog: nativeOptions.nativeCatalog, nativeBaseUrl: 'http://127.0.0.1:1/native-v1-fixture', silent: true });
      try {
        assert.equal(v.modelsPath, expectedModelsCache, 'async offline models path: ' + v.modelsPath);
        assert.equal(v.addonPath, path.join(expectedNativeCache, 'chelsea_node.node'), 'async offline addon path: ' + v.addonPath);
        const y = await v.process(new Float32Array(960));
        assert.equal(y.every(Number.isFinite), true);
        assert.deepEqual(await v.embeddingList(), []);
      } finally { await v.close(); }
      console.log('offline-reuse async inference OK');
      // Phase 3: explicit models override directory wins when provided.
      if (process.env.CHELSEA_TEST_MODELS) {
        const explicit = process.env.CHELSEA_TEST_MODELS;
        const s2 = new pkg.ChelseaSync(explicit, pkg.syntheticEmbedding(), nativeOptions);
        try {
          assert.equal(s2.modelsPath, path.resolve(explicit));
          assert.equal(s2.process(new Float32Array(960)).every(Number.isFinite), true);
        } finally { s2.close(); }
        console.log('explicit-override inference OK');
      }
      console.log('installed-package smoke OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
		const probeFile = path.join(project, "probe.cjs");
		fs.writeFileSync(probeFile, probe);
		const out = await runAsync(process.execPath, [probeFile], {
			cwd: project,
			env: {
				XDG_CACHE_HOME: cacheHome,
				CHELSEA_MODELS_BASE_URL: fixture.modelsBaseUrl,
				CHELSEA_MODELS_SILENT: "1",
				CHELSEA_NATIVE_BASE_URL: fixture.nativeBaseUrl,
				CHELSEA_NATIVE_FIXTURE_CATALOG: fixtureCatalogPath,
				CHELSEA_SMOKE_HOST_TAG: hostTag,
				...(models ? { CHELSEA_TEST_MODELS: models } : {}),
			},
		});
		console.log(out.trim());

		console.log("PASS pack-smoke");
	} finally {
		await fixture.close();
	}
})().catch((e) => {
	console.error("pack-smoke FAILED:", e.message);
	if (e.stdout) console.error(String(e.stdout));
	if (e.stderr) console.error(String(e.stderr));
	process.exit(1);
});
