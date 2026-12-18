"use strict";

/**
 * npm pack / install smoke test for chelsea-core.
 *
 * Packs the package into $TMPDIR, installs the tarball into a scratch
 * directory under $TMPDIR (no network, no registry), then loads the
 * installed copy and — when CHELSEA_TEST_MODELS points at a models
 * directory — processes a frame through both the async and sync APIs.
 * Also audits the tarball listing for private files the prepack check
 * might have missed.
 *
 * Usage:
 *   CHELSEA_TEST_MODELS=/path/to/models node scripts/pack-smoke.cjs
 *
 * Without CHELSEA_TEST_MODELS this is a load-only smoke (exports, addon
 * dimension/ABI) — inference is NOT claimed. The tarball audit also
 * requires the template MIT notice (LICENSE-MIT) to be packed.
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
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

(async () => {
	console.log(`scratch: ${scratch}`);

	// 1. Pack (runs the prepack audit first). npm prints the prepack
	// script's stdout before the JSON array, so parse from the first '['.
	const packOut = run("npm", ["pack", "--pack-destination", scratch, "--json"]);
	const packed = JSON.parse(packOut.slice(packOut.indexOf("[")));
	const tarball = path.join(scratch, packed[0].filename);
	console.log(
		`packed: ${packed[0].filename} (${packed[0].size} bytes, ${packed[0].files.length} files)`,
	);

	// 2. Audit the actual tarball listing.
	const listing = run("tar", ["-tzf", tarball]).split("\n").filter(Boolean);
	const forbidden = [];
	for (const entry of listing) {
		const base = path.basename(entry).toLowerCase();
		if (/\.(onnx|npy|npz|bin|pt|pth|safetensors|weights)$/.test(base))
			forbidden.push(entry);
		if (base.includes("fortune") || base.includes("flamingo"))
			forbidden.push(entry);
		if (entry.includes("node_modules/") || entry.includes("__pycache__/"))
			forbidden.push(entry);
		if (entry.includes("deps/") || entry.includes("build/")) {
			// build/Release staging is not packed; the prebuild convention lives
			// under prebuilds/ and is the only native payload allowed.
			if (!entry.startsWith("package/prebuilds/")) forbidden.push(entry);
		}
	}
	if (forbidden.length) {
		throw new Error(
			`tarball contains forbidden entries:\n  ${forbidden.join("\n  ")}`,
		);
	}
	if (!listing.includes("package/LICENSE-MIT")) {
		throw new Error(
			"tarball is missing package/LICENSE-MIT (template MIT notice must ship)",
		);
	}
	if (!listing.includes("package/CREDITS.md")) {
		throw new Error(
			"tarball is missing package/CREDITS.md (Chelsea provenance must ship)",
		);
	}
	console.log(
		`tarball audit OK (${listing.length} entries, LICENSE-MIT + CREDITS.md present)`,
	);

	// 3. Install the tarball into a scratch project (offline).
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
		{ cwd: project },
	);
	console.log("install OK");

	// 4. Load the installed copy and exercise it.
	const models = process.env.CHELSEA_TEST_MODELS;
	const probe = `
    const pkg = require('chelsea-core');
    const assert = require('node:assert/strict');
    assert.equal(typeof pkg.Chelsea, 'function');
    assert.equal(typeof pkg.ChelseaSync, 'function');
    assert.equal(typeof pkg.ChelseaError, 'function');
    const dim = pkg.getEmbeddingDim();
    assert.equal(dim, 256);
    const abi = pkg.getAbiVersion();
    assert.equal((abi >> 16) & 0xff, 1);
    const models = process.env.CHELSEA_TEST_MODELS;
    if (!models) { console.log('load-only OK (no CHELSEA_TEST_MODELS)'); process.exit(0); }
    (async () => {
      const target = pkg.syntheticEmbedding();
      // Synchronous API.
      const s = new pkg.ChelseaSync(models, target);
      try {
        const y = s.process(new Float32Array(960));
        assert.equal(y.every(Number.isFinite), true);
        s.registerEmbedding('alt', target);
        assert.equal(s.embeddingExists('alt'), true);
        assert.equal(s.selectedEmbedding(), '');
      } finally { s.close(); }
      // Asynchronous API.
      const v = await pkg.Chelsea.create(models, target);
      try {
        const y = await v.process(new Float32Array(960));
        assert.equal(y.every(Number.isFinite), true);
        assert.deepEqual(await v.embeddingList(), []);
      } finally { await v.close(); }
      console.log('installed-package inference OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
	const probeFile = path.join(project, "probe.cjs");
	fs.writeFileSync(probeFile, probe);
	const out = run(process.execPath, [probeFile], {
		cwd: project,
		env: models ? { CHELSEA_TEST_MODELS: models } : {},
	});
	console.log(out.trim());

	console.log("PASS pack-smoke");
})().catch((e) => {
	console.error("pack-smoke FAILED:", e.message);
	if (e.stdout) console.error(String(e.stdout));
	if (e.stderr) console.error(String(e.stderr));
	process.exit(1);
});
