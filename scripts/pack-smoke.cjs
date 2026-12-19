"use strict";

/**
 * npm pack / install smoke test for chelsea-core (models-v1 split).
 *
 * Packs the package into $TMPDIR, installs the tarball into a scratch
 * directory under $TMPDIR (no registry), then loads the installed
 * copy and verifies the model-distribution contract end to end:
 *
 *   1. the tarball contains ZERO `.onnx` weights (catalog + license
 *      texts only) — this is what keeps `npm publish` under its size
 *      limit after the 220 MB / HTTP 413 failure;
 *   2. cold-cache first use: the installed package downloads the five
 *      pinned models from a loopback fixture server (the staged
 *      `models/*.onnx` in this repo, standing in for the GitHub
 *      release `models-v1`) into a fresh `$XDG_CACHE_HOME`, verifies
 *      them, and runs inference through BOTH the sync (child
 *      downloader) and async APIs;
 *   3. offline reuse: with the base URL pointed at a dead port, a
 *      second handle resolves from the verified cache, no network;
 *   4. multiplatform layout (0.1.1): the main tarball carries no
 *      native binaries. The host platform tarball is installed
 *      alongside it when found under $CHELSEA_RELEASE_DIST (default
 *      release-dist/tarballs/) or named by $CHELSEA_PLATFORM_TARBALL;
 *      otherwise a locally staged prebuilds/<host-tag>/ slot is copied
 *      into the installed main package as a dev-checkout fallback so
 *      the smoke remains runnable before a full assembly;
 *   5. explicit override: `$CHELSEA_TEST_MODELS`, when set, is used
 *      exactly as given.
 *
 * Usage:
 *   CHELSEA_TEST_MODELS=/path/to/models node scripts/pack-smoke.cjs
 *
 * The fixture server runs in THIS process; the probe is a child
 * process, so ChelseaSync's blocking child downloader cannot starve
 * it (unlike a same-process server — see test/model-download.test.cjs).
 */

const { execFileSync, spawn } = require("node:child_process");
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
 * server, so its event loop must stay free while the probe's sync
 * downloader child fetches models — `execFileSync` here would
 * deadlock exactly like a same-process server.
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
 * Start the loopback models-v1 fixture server over the staged
 * `models/*.onnx` files in this repo (stand-in for the GitHub
 * release assets; pins are verified by the client).
 *
 * @returns {Promise<{ baseUrl: string, close: () => Promise<void> }>} Server handle.
 */
function startFixtureServer() {
	const modelsDir = path.join(root, "models");
	const server = http.createServer((req, res) => {
		const parts = new URL(req.url || "/", "http://127.0.0.1").pathname
			.split("/")
			.filter(Boolean);
		if (parts.length !== 2 || parts[0] !== "models-v1") {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		const file = parts[1];
		if (file !== path.basename(file) || !file.endsWith(".onnx")) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		const full = path.join(modelsDir, file);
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
				baseUrl: `http://127.0.0.1:${port}/models-v1`,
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
	const fixture = await startFixtureServer();
	try {
		// 1. Pack (runs the prepack audit first). npm prints the prepack
		// script's stdout before the JSON array, so parse from the first '['.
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

		// 2. Audit the actual tarball listing: ZERO weights, catalog and
		// license texts present, no private/cache payload.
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
			// 0.1.1 layout: the main tarball is a JS shell. Native
			// binaries ship only in the platform optional packages.
			if (entry.startsWith("package/prebuilds/"))
				forbidden.push(`native prebuild in main tarball: ${entry}`);
			if (/\.(node|so|dll|dylib)$/.test(base))
				forbidden.push(`native binary in main tarball: ${entry}`);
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
			"package/LICENSE",
			"package/LICENSE-MIT",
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
			`tarball audit OK (${listing.length} entries, zero .onnx, LICENSE + ORT notices present)`,
		);

		// 3. Install the tarball into a scratch project (offline).
		const project = path.join(scratch, "project");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(
			path.join(project, "package.json"),
			JSON.stringify({ name: "smoke", version: "0.0.0", private: true }),
		);
		const pkgVersion = JSON.parse(
			fs.readFileSync(path.join(root, "package.json"), "utf8"),
		).version;
		const platArch = `${process.platform}-${process.arch}`;
		const hostTag =
			process.platform === "linux" ? `${platArch}-glibc` : platArch;
		const platformTarballName = `chelsea-core-${hostTag}-${pkgVersion}.tgz`;
		let platformTarball = process.env.CHELSEA_PLATFORM_TARBALL || null;
		if (!platformTarball) {
			const candidate = path.join(
				process.env.CHELSEA_RELEASE_DIST ||
					path.join(root, "release-dist", "tarballs"),
				platformTarballName,
			);
			if (fs.existsSync(candidate)) platformTarball = candidate;
		}
		const installArgs = [
			"install",
			tarball,
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--no-progress",
		];
		if (platformTarball) {
			installArgs.splice(2, 0, platformTarball);
			console.log(`installing platform tarball: ${platformTarball}`);
		} else {
			// The 0.1.1 optionalDependencies are not on the registry
			// until publish day. Omit them here, then simulate the
			// platform package payload with the locally staged slot
			// (loader fallback for dev checkouts) when one exists.
			installArgs.push("--omit=optional");
			const localSlot = path.join(root, "prebuilds", hostTag);
			if (!fs.existsSync(path.join(localSlot, "chelsea_node.node"))) {
				throw new Error(
					`no platform tarball for ${hostTag} under release-dist/tarballs ` +
						"and no local prebuilds/" +
						hostTag +
						" slot. Run: node scripts/assemble-release.cjs --from-local-prebuilds " +
						"(local rehearsal) or --artifacts-dir <ci-artifacts> (exact-commit CI).",
				);
			}
			console.log(
				`no platform tarball found; using local prebuild slot ${localSlot} as dev fallback after install`,
			);
		}
		run("npm", installArgs, {
			cwd: project,
			env: { npm_config_cache: path.join(scratch, "npm-cache") },
		});
		if (!platformTarball) {
			const destSlot = path.join(
				project,
				"node_modules",
				"chelsea-core",
				"prebuilds",
				hostTag,
			);
			fs.mkdirSync(path.dirname(destSlot), { recursive: true });
			fs.cpSync(path.join(root, "prebuilds", hostTag), destSlot, {
				recursive: true,
			});
			console.log(`copied local slot into installed package: ${destSlot}`);
		}
		console.log("install OK");

		// 4. Cold-cache probe against the installed copy. A fresh
		// XDG_CACHE_HOME inside scratch proves first-use download into
		// ~/.cache/chelsea-core shape; the fixture base URL stands in
		// for the GitHub release.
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
    const dim = pkg.getEmbeddingDim();
    assert.equal(dim, 256);
    const builtins = pkg.listBuiltinEmbeddings();
    assert.deepEqual(builtins.map((b) => b.id), ['skye', 'sebastien', 'axel', 'harper', 'quinn', 'justus', 'solara']);
    for (const b of builtins) {
      const loaded = pkg.loadBuiltinEmbedding(b.id);
      assert.equal(loaded.sha256, b.sha256);
      assert.equal(loaded.values.length, 256);
    }
    const abi = pkg.getAbiVersion();
    assert.equal((abi >> 16) & 0xff, 1);
    const cacheHome = process.env.XDG_CACHE_HOME;
    assert.ok(cacheHome, 'XDG_CACHE_HOME set by pack-smoke');
    const expectedCache = path.join(cacheHome, 'chelsea-core', 'models-v1');
    (async () => {
      const skye = pkg.loadBuiltinEmbedding('skye').values;
      // Phase 1 (cold cache): ChelseaSync default resolution downloads
      // via the bounded child downloader from the fixture server.
      const s = new pkg.ChelseaSync(skye);
      try {
        assert.equal(s.modelsPath, expectedCache, 'sync cold path: ' + s.modelsPath);
        const y = s.process(new Float32Array(960));
        assert.equal(y.every(Number.isFinite), true);
      } finally { s.close(); }
      console.log('cold-cache sync download + inference OK');
      // Phase 2 (offline reuse): dead base URL, verified cache wins.
      process.env.CHELSEA_MODELS_BASE_URL = 'http://127.0.0.1:1/models-v1';
      const v = await pkg.Chelsea.create(skye);
      try {
        assert.equal(v.modelsPath, expectedCache, 'async offline path: ' + v.modelsPath);
        const y = await v.process(new Float32Array(960));
        assert.equal(y.every(Number.isFinite), true);
        assert.deepEqual(await v.embeddingList(), []);
      } finally { await v.close(); }
      console.log('offline-reuse async inference OK');
      // Phase 3: explicit override directory wins when provided.
      if (process.env.CHELSEA_TEST_MODELS) {
        const explicit = process.env.CHELSEA_TEST_MODELS;
        const s2 = new pkg.ChelseaSync(explicit, pkg.syntheticEmbedding());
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
				CHELSEA_MODELS_BASE_URL: fixture.baseUrl,
				CHELSEA_MODELS_SILENT: "1",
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
