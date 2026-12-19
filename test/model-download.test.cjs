"use strict";

/**
 * First-use model download tests (models-v1 distribution).
 *
 * Fully local: a tiny fixture catalog (same five file names, small
 * deterministic contents) is served over a loopback HTTP server, so
 * cold-cache download, corrupt-cache repair, offline reuse,
 * concurrency dedupe, the synchronous child downloader, and the
 * disabled-download error paths are exercised with zero network
 * beyond 127.0.0.1 and zero native-addon requirements. Real-model
 * cold-cache inference is covered by scripts/pack-smoke.cjs.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {
	ensureModelsDownloaded,
	ensureModelsDownloadedSync,
	loadCatalog,
} = require("../lib/models.cjs");
const { resolveModelsPathAsync } = require("../lib/index.cjs");

const FILES = ["fbank.onnx", "asr.onnx", "gtm.onnx", "dit.onnx", "freev.onnx"];
const TAG = "models-v1-test";

/** @type {string} */
let fixtureDir;
/** @type {object} */
let fixtureCatalog;
/** @type {string} */
let fixtureCatalogPath;
/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let baseUrl;
/** @type {Map<string, number>} */
const hits = new Map();

/**
 * Deterministic fixture bytes for one file.
 *
 * @param {string} file Bare file name.
 * @returns {Buffer} Fixture contents.
 */
function fixtureBytes(file) {
	const seed = file.length * 977 + file.charCodeAt(0);
	const size = 2048 + seed * 13;
	const buf = Buffer.alloc(size);
	for (let i = 0; i < size; i++) buf[i] = (seed + i * 31) & 0xff;
	return buf;
}

before(async () => {
	fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "chelsea-fixture-"));
	const models = FILES.map((file) => {
		const bytes = fixtureBytes(file);
		fs.writeFileSync(path.join(fixtureDir, file), bytes);
		return {
			id: file.replace(/\.onnx$/, ""),
			file,
			bytes: bytes.length,
			sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
		};
	});
	fixtureCatalog = {
		schema_version: 1,
		download: { tag: TAG, baseUrl: "" },
		models,
	};
	fixtureCatalogPath = path.join(fixtureDir, "catalog.json");
	fs.writeFileSync(fixtureCatalogPath, JSON.stringify(fixtureCatalog));

	server = http.createServer((req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		hits.set(url.pathname, (hits.get(url.pathname) || 0) + 1);
		const parts = url.pathname.split("/").filter(Boolean);
		// /redir/<tag>/<file> -> 302 to /<tag>/<file> (redirect exercise)
		if (parts[0] === "redir") {
			res.writeHead(302, { location: `/${parts[1]}/${parts[2]}` });
			res.end();
			return;
		}
		if (parts.length !== 2 || parts[0] !== TAG) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		const file = parts[1];
		if (!FILES.includes(file)) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		const bytes = fs.readFileSync(path.join(fixtureDir, file));
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-length": String(bytes.length),
		});
		res.end(bytes);
	});
	await new Promise((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = /** @type {{ port: number }} */ (server.address());
	baseUrl = `http://127.0.0.1:${port}/${TAG}`;
});

after(async () => {
	await new Promise((resolve) => {
		server.close(resolve);
	});
	fs.rmSync(fixtureDir, { recursive: true, force: true });
});

/**
 * Fresh empty cache root per test.
 *
 * @returns {string} Absolute temp cache root.
 */
function freshCache() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "chelsea-cache-"));
}

/**
 * Start a sidecar fixture server in its own process. Required for
 * the synchronous tests: `spawnSync` blocks this process's event
 * loop, so an in-process server could never answer the child
 * downloader (the async tests use the in-process server above).
 *
 * @returns {Promise<{ baseUrl: string, stop: () => void }>} Server handle.
 */
function startSidecarServer() {
	const script = `
		const fs = require("node:fs");
		const http = require("node:http");
		const path = require("node:path");
		const dir = process.argv[1];
		const tag = process.argv[2];
		const server = http.createServer((req, res) => {
			const parts = new URL(req.url || "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
			if (parts.length !== 2 || parts[0] !== tag) { res.writeHead(404); res.end(); return; }
			const file = path.join(dir, parts[1]);
			if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
			const bytes = fs.readFileSync(file);
			res.writeHead(200, { "content-length": String(bytes.length) });
			res.end(bytes);
		});
		server.listen(0, "127.0.0.1", () => {
			process.stdout.write("PORT " + server.address().port + "\\n");
		});
	`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["-e", script, fixtureDir, TAG], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		/** @type {string} */
		let buf = "";
		child.stdout.on("data", (chunk) => {
			buf += String(chunk);
			const match = /PORT (\d+)/.exec(buf);
			if (match) {
				resolve({
					baseUrl: `http://127.0.0.1:${match[1]}/${TAG}`,
					stop: () => {
						child.kill();
					},
				});
			}
		});
		child.on("error", reject);
	});
}

/**
 * Assert a models directory matches the fixture pins exactly.
 *
 * @param {string} dir Models directory.
 * @returns {void}
 */
function assertFixtureIntact(dir) {
	for (const entry of fixtureCatalog.models) {
		const bytes = fs.readFileSync(path.join(dir, entry.file));
		assert.equal(bytes.length, entry.bytes, `${entry.file} size`);
		assert.equal(
			crypto.createHash("sha256").update(bytes).digest("hex"),
			entry.sha256,
			`${entry.file} sha256`,
		);
	}
}

test("models: cold-cache async download verifies pins, progress, atomic publish", async () => {
	const cacheDir = freshCache();
	/** @type {Array<Record<string, unknown>>} */
	const events = [];
	const chunks = [];
	const fakeStream = {
		isTTY: true,
		/** @param {string} s */ write(s) {
			chunks.push(s);
		},
	};
	const dir = await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: baseUrl,
		progressStream: fakeStream,
		onProgress: (info) => {
			events.push({ ...info });
		},
	});
	assert.equal(dir, path.join(cacheDir, TAG));
	assertFixtureIntact(dir);
	// One done event per file, percents monotonic per file.
	for (const file of FILES) {
		const fileEvents = events.filter((e) => e.file === file);
		assert.ok(fileEvents.length > 0, `progress events for ${file}`);
		assert.equal(fileEvents[fileEvents.length - 1].done, true);
		assert.equal(fileEvents[fileEvents.length - 1].percent, 100);
	}
	assert.ok(chunks.join("").includes("%"), "tuning bar rendered (%)");
	// No temp leftovers after atomic publish.
	const leftovers = fs.readdirSync(dir).filter((n) => n.includes(".part-"));
	assert.deepEqual(leftovers, []);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: offline reuse needs no network once cached", async () => {
	const cacheDir = freshCache();
	const dir = await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: baseUrl,
		silent: true,
	});
	assertFixtureIntact(dir);
	// Unreachable base URL: a verified cache must still resolve.
	const again = await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: "http://127.0.0.1:1/models-v1-test",
		silent: true,
	});
	assert.equal(again, dir);
	const againSync = ensureModelsDownloadedSync({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: "http://127.0.0.1:1/models-v1-test",
		silent: true,
	});
	assert.equal(againSync, dir);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: corrupt cache entry is detected and repaired", async () => {
	const cacheDir = freshCache();
	const dir = await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: baseUrl,
		silent: true,
	});
	// Flip a byte in place (same size, wrong hash).
	const victim = path.join(dir, "gtm.onnx");
	const bytes = fs.readFileSync(victim);
	bytes[0] ^= 0xff;
	fs.writeFileSync(victim, bytes);
	const repaired = await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: baseUrl,
		silent: true,
	});
	assert.equal(repaired, dir);
	assertFixtureIntact(dir);
	// Truncation (wrong size) repairs too, via the sync path with a
	// sidecar server process (spawnSync blocks this event loop).
	fs.writeFileSync(path.join(dir, "dit.onnx"), Buffer.from([1, 2, 3]));
	const sidecar = await startSidecarServer();
	try {
		ensureModelsDownloadedSync({
			cacheDir,
			catalog: fixtureCatalog,
			modelBaseUrl: sidecar.baseUrl,
			silent: true,
		});
	} finally {
		sidecar.stop();
	}
	assertFixtureIntact(dir);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: concurrent first uses dedupe to one download", async () => {
	const cacheDir = freshCache();
	const before = new Map(hits);
	const results = await Promise.all([
		ensureModelsDownloaded({
			cacheDir,
			catalog: fixtureCatalog,
			modelBaseUrl: baseUrl,
			silent: true,
		}),
		ensureModelsDownloaded({
			cacheDir,
			catalog: fixtureCatalog,
			modelBaseUrl: baseUrl,
			silent: true,
		}),
		ensureModelsDownloaded({
			cacheDir,
			catalog: fixtureCatalog,
			modelBaseUrl: baseUrl,
			silent: true,
		}),
	]);
	assert.ok(results.every((d) => d === results[0]));
	assertFixtureIntact(results[0]);
	for (const file of FILES) {
		const key = `/${TAG}/${file}`;
		const delta = (hits.get(key) || 0) - (before.get(key) || 0);
		assert.equal(delta, 1, `${file} downloaded exactly once (got ${delta})`);
	}
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: synchronous child-process downloader fills a cold cache", {
	timeout: 60000,
}, async () => {
	const cacheDir = freshCache();
	const sidecar = await startSidecarServer();
	try {
		const dir = ensureModelsDownloadedSync({
			cacheDir,
			catalog: fixtureCatalogPath,
			modelBaseUrl: sidecar.baseUrl,
			silent: true,
		});
		assert.equal(dir, path.join(cacheDir, TAG));
		assertFixtureIntact(dir);
	} finally {
		sidecar.stop();
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("models: redirects are followed (GitHub release shape)", async () => {
	const cacheDir = freshCache();
	const { port } = /** @type {{ port: number }} */ (server.address());
	const redirBase = `http://127.0.0.1:${port}/redir/${TAG}`;
	const dir = await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: redirBase,
		silent: true,
	});
	assertFixtureIntact(dir);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: HTTP failure is actionable and leaves no temp files", async () => {
	const cacheDir = freshCache();
	const { port } = /** @type {{ port: number }} */ (server.address());
	await assert.rejects(
		ensureModelsDownloaded({
			cacheDir,
			catalog: fixtureCatalog,
			modelBaseUrl: `http://127.0.0.1:${port}/no-such-tag`,
			silent: true,
		}),
		(e) =>
			e instanceof Error &&
			/404/.test(e.message) &&
			e.message.includes("fbank.onnx") &&
			/CHELSEA_MODELS|options\.models/.test(e.message),
	);
	const modelsDir = path.join(cacheDir, TAG);
	const leftovers = fs.existsSync(modelsDir)
		? fs.readdirSync(modelsDir).filter((n) => n.includes(".part-"))
		: [];
	assert.deepEqual(leftovers, []);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: downloadModels=false fails actionably on a cold cache", async () => {
	const cacheDir = freshCache();
	await assert.rejects(
		ensureModelsDownloaded({
			cacheDir,
			catalog: fixtureCatalog,
			modelBaseUrl: baseUrl,
			downloadModels: false,
			silent: true,
		}),
		(e) =>
			e instanceof Error &&
			/downloading is disabled/.test(e.message) &&
			e.message.includes(cacheDir),
	);
	assert.throws(
		() =>
			ensureModelsDownloadedSync({
				cacheDir,
				catalog: fixtureCatalog,
				modelBaseUrl: baseUrl,
				downloadModels: false,
				silent: true,
			}),
		/downloading is disabled/,
	);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: silent suppresses terminal progress (callback still fires)", async () => {
	const cacheDir = freshCache();
	const chunks = [];
	let callbackCount = 0;
	await ensureModelsDownloaded({
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: baseUrl,
		silent: true,
		forceProgress: true,
		progressStream: {
			isTTY: true,
			/** @param {string} s */ write(s) {
				chunks.push(s);
			},
		},
		onProgress: () => {
			callbackCount++;
		},
	});
	assert.deepEqual(chunks, []);
	assert.ok(callbackCount > 0);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: explicit override is used as-is and never downloads", async () => {
	const explicitDir = freshCache();
	const cacheDir = freshCache();
	const before = new Map(hits);
	const dir = await resolveModelsPathAsync(explicitDir, {
		cacheDir,
		catalog: fixtureCatalog,
		modelBaseUrl: "http://127.0.0.1:1/never-used",
	});
	assert.equal(dir, path.resolve(explicitDir));
	let totalDelta = 0;
	for (const [k, v] of hits) totalDelta += v - (before.get(k) || 0);
	assert.equal(totalDelta, 0, "no fixture request for explicit override");
	const cached = path.join(cacheDir, TAG);
	assert.equal(fs.existsSync(cached), false, "cache untouched for explicit");
	fs.rmSync(explicitDir, { recursive: true, force: true });
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("models: catalog validation rejects traversal and bad pins", () => {
	assert.throws(
		() =>
			loadCatalog({
				models: [
					{
						file: "../evil.onnx",
						bytes: 10,
						sha256: "0".repeat(64),
					},
				],
			}),
		/bare file name/,
	);
	assert.throws(
		() =>
			loadCatalog({
				models: [{ file: "x.onnx", bytes: 10, sha256: "zz" }],
			}),
		/64 lowercase hex/,
	);
	assert.throws(() => loadCatalog({ models: [] }), /empty|models/);
});
