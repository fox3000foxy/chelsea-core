"use strict";

/**
 * First-use native prebuild download tests (native-v1 distribution).
 *
 * Fully local: a tiny fixture catalog (host platform tag, small
 * deterministic slot files) is packed into a `.tar.gz` by a minimal
 * in-test ustar writer and served over a loopback HTTP server, so
 * cold-cache download, safe extraction, offline reuse, corrupt-cache
 * repair, concurrency dedupe, the synchronous child downloader, the
 * disabled-download error path, archive/file integrity failures,
 * unsafe archive entries (traversal, symlink, unexpected, duplicate,
 * missing), explicit-addon bypass, and unsupported-platform errors
 * are exercised with zero network beyond 127.0.0.1 and zero native
 * addon requirements. Real-archive inference is covered by
 * scripts/pack-smoke.cjs and the cold-cache installed-package test.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const {
	detectNativeTag,
	ensureAddonPath,
	ensureAddonPathSync,
	ensureNativeDownloaded,
	ensureNativeDownloadedSync,
	extractTarGzSafely,
	loadNativeCatalog,
	resolveLocalAddonPath,
} = require("../lib/native.cjs");

const platArch = `${process.platform}-${process.arch}`;
const HOST_TAG = process.platform === "linux" ? `${platArch}-glibc` : platArch;
const [HOST_OS, HOST_CPU, HOST_LIBC_RAW] = HOST_TAG.split("-");
const HOST_LIBC = HOST_LIBC_RAW || null;
const ASSET = `chelsea-native-${HOST_TAG}.tar.gz`;
const RELEASE_TAG = "native-v1-test";
const COMPANION =
	process.platform === "win32"
		? "fake.dll"
		: process.platform === "darwin"
			? "libfake.dylib"
			: "libfake.so.2";

/**
 * Deterministic fixture bytes for one slot file.
 *
 * @param {string} name Bare file name.
 * @returns {Buffer} Fixture contents.
 */
function fixtureBytes(name) {
	const seed = name.length * 131 + name.charCodeAt(0);
	const size = 1024 + seed * 7;
	const buf = Buffer.alloc(size);
	for (let i = 0; i < size; i++) buf[i] = (seed + i * 17) & 0xff;
	return buf;
}

/**
 * One ustar header+data entry (512-byte multiples).
 *
 * @param {string} name Entry name (may contain `/` for negative tests).
 * @param {Buffer} content File contents.
 * @param {string} [typeflag] Tar typeflag ("0" regular, "2" symlink).
 * @returns {Buffer} Header and padded data.
 */
function tarEntry(name, content, typeflag = "0") {
	const header = Buffer.alloc(512);
	header.write(name, 0, 100, "utf8");
	header.write("0000644\0", 100, 8, "utf8");
	header.write("0000000\0", 108, 8, "utf8");
	header.write("0000000\0", 116, 8, "utf8");
	header.write(
		`${content.length.toString(8).padStart(11, "0")}\0`,
		124,
		12,
		"utf8",
	);
	header.write("00000000000\0", 136, 12, "utf8");
	header.fill(0x20, 148, 156);
	header.write(typeflag, 156, 1, "utf8");
	header.write("ustar\0", 257, 6, "utf8");
	header.write("00", 263, 2, "utf8");
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += header[i];
	header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
	const padding = (512 - (content.length % 512)) % 512;
	return Buffer.concat([header, content, Buffer.alloc(padding)]);
}

/**
 * Pack entries into a gzipped tar archive (in-test writer).
 *
 * @param {Array<{ name: string, content: Buffer, type?: string }>} entries Entries.
 * @returns {Buffer} Gzipped archive bytes.
 */
function makeTarGz(entries) {
	const parts = entries.map((e) => tarEntry(e.name, e.content, e.type));
	parts.push(Buffer.alloc(1024));
	return zlib.gzipSync(Buffer.concat(parts));
}

/**
 * @param {Buffer} buf Bytes.
 * @returns {string} Lowercase hex SHA-256.
 */
function sha256(buf) {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

/** The good fixture slot contents. */
const SLOT_FILES = {
	"chelsea_node.node": fixtureBytes("chelsea_node.node"),
	[COMPANION]: fixtureBytes(COMPANION),
};
const GOOD_ARCHIVE = makeTarGz(
	Object.entries(SLOT_FILES).map(([name, content]) => ({ name, content })),
);

/**
 * Build a fixture catalog pinning `archive` and `files`.
 *
 * @param {{ archive?: Buffer, files?: Record<string, Buffer>, archiveSha256?: string, fileSha256?: Record<string, string> }} [over] Overrides.
 * @returns {object} Catalog object for loadNativeCatalog/ensure options.
 */
function fixtureCatalog(over = {}) {
	const archive = over.archive || GOOD_ARCHIVE;
	const files = over.files || SLOT_FILES;
	return {
		schema_version: 1,
		download: { tag: RELEASE_TAG, baseUrl: "" },
		platforms: {
			[HOST_TAG]: {
				os: HOST_OS,
				cpu: HOST_CPU,
				libc: HOST_LIBC,
				asset: ASSET,
				bytes: archive.length,
				sha256: over.archiveSha256 || sha256(archive),
				files: Object.entries(files).map(([file, content]) => ({
					file,
					bytes: content.length,
					sha256: over.fileSha256?.[file] || sha256(content),
				})),
			},
		},
	};
}

/** @type {string} */
let fixtureDir;
/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let baseUrl;
/** @type {Map<string, number>} */
const hits = new Map();
/** @type {Map<string, Buffer>} */
const served = new Map();

before(async () => {
	fixtureDir = fs.mkdtempSync(
		path.join(os.tmpdir(), "chelsea-native-fixture-"),
	);
	fs.writeFileSync(path.join(fixtureDir, ASSET), GOOD_ARCHIVE);
	served.set(ASSET, GOOD_ARCHIVE);
	server = http.createServer((req, res) => {
		const parts = new URL(req.url || "/", "http://127.0.0.1").pathname
			.split("/")
			.filter(Boolean);
		hits.set(parts.join("/"), (hits.get(parts.join("/")) || 0) + 1);
		const file = parts[1];
		const buf = file ? served.get(file) : undefined;
		if (!buf) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-length": String(buf.length),
		});
		res.end(buf);
	});
	await new Promise((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = /** @type {{ port: number }} */ (server.address());
	baseUrl = `http://127.0.0.1:${port}/${RELEASE_TAG}`;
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
	return fs.mkdtempSync(path.join(os.tmpdir(), "chelsea-native-cache-"));
}

/**
 * Standard ensure options for this host fixture.
 *
 * @param {string} cacheDir Cache root.
 * @param {object} [catalog] Fixture catalog object.
 * @returns {object} Options.
 */
function ensureOptions(cacheDir, catalog) {
	return {
		cacheDir,
		nativeCatalog: catalog || fixtureCatalog(),
		nativeBaseUrl: baseUrl,
		nativePlatformTag: HOST_TAG,
		silent: true,
	};
}

/**
 * Assert a slot directory matches the good fixture bytes exactly.
 *
 * @param {string} slotDir Slot directory.
 * @returns {void}
 */
function assertSlotIntact(slotDir) {
	for (const [name, content] of Object.entries(SLOT_FILES)) {
		const got = fs.readFileSync(path.join(slotDir, name));
		assert.deepEqual(got, content, `${name} contents`);
	}
	assert.deepEqual(
		fs.readdirSync(slotDir).sort(),
		Object.keys(SLOT_FILES).sort(),
		"slot contains exactly the pinned files",
	);
}

/**
 * Start a sidecar fixture server in its own process (the sync child
 * downloader blocks this process's event loop via spawnSync).
 *
 * @returns {Promise<{ baseUrl: string, stop: () => void }>} Server handle.
 */
function startSidecarServer() {
	const script = `
		const fs = require("node:fs");
		const http = require("node:http");
		const path = require("node:path");
		const dir = process.argv[1];
		const asset = process.argv[2];
		const server = http.createServer((req, res) => {
			const parts = new URL(req.url || "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
			if (parts[1] !== asset) { res.writeHead(404); res.end(); return; }
			const bytes = fs.readFileSync(path.join(dir, asset));
			res.writeHead(200, { "content-length": String(bytes.length) });
			res.end(bytes);
		});
		server.listen(0, "127.0.0.1", () => {
			process.stdout.write("PORT " + server.address().port + "\\n");
		});
	`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["-e", script, fixtureDir, ASSET], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		/** @type {string} */
		let buf = "";
		child.stdout.on("data", (chunk) => {
			buf += String(chunk);
			const match = /PORT (\d+)/.exec(buf);
			if (match) {
				resolve({
					baseUrl: `http://127.0.0.1:${match[1]}/${RELEASE_TAG}`,
					stop: () => {
						child.kill();
					},
				});
			}
		});
		child.on("error", reject);
	});
}

test("native: cold-cache async download verifies pins and extracts safely", async () => {
	const cacheDir = freshCache();
	const before = new Map(hits);
	const dir = await ensureNativeDownloaded(ensureOptions(cacheDir));
	assert.equal(dir, path.join(cacheDir, RELEASE_TAG, HOST_TAG));
	assertSlotIntact(dir);
	const key = `${RELEASE_TAG}/${ASSET}`;
	assert.equal(
		(hits.get(key) || 0) - (before.get(key) || 0),
		1,
		"one archive download",
	);
	const leftovers = fs
		.readdirSync(path.join(cacheDir, RELEASE_TAG))
		.filter((n) => n.includes(".part-") || n.includes(".extract-"));
	assert.deepEqual(leftovers, []);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: offline reuse needs no network once cached (async and sync)", async () => {
	const cacheDir = freshCache();
	const dir = await ensureNativeDownloaded(ensureOptions(cacheDir));
	assertSlotIntact(dir);
	const dead = {
		...ensureOptions(cacheDir),
		nativeBaseUrl: "http://127.0.0.1:1/native-v1-test",
	};
	assert.equal(await ensureNativeDownloaded(dead), dir);
	assert.equal(ensureNativeDownloadedSync(dead), dir);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: corrupt cached file is detected and repaired", async () => {
	const cacheDir = freshCache();
	const dir = await ensureNativeDownloaded(ensureOptions(cacheDir));
	const victim = path.join(dir, COMPANION);
	const bytes = fs.readFileSync(victim);
	bytes[0] ^= 0xff;
	fs.writeFileSync(victim, bytes);
	const repaired = await ensureNativeDownloaded(ensureOptions(cacheDir));
	assert.equal(repaired, dir);
	assertSlotIntact(dir);
	// Truncation (wrong size) repairs too, through the sync child path.
	fs.writeFileSync(path.join(dir, "chelsea_node.node"), Buffer.from([1, 2, 3]));
	const sidecar = await startSidecarServer();
	try {
		ensureNativeDownloadedSync({
			...ensureOptions(cacheDir),
			nativeBaseUrl: sidecar.baseUrl,
		});
	} finally {
		sidecar.stop();
	}
	assertSlotIntact(dir);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: concurrent first uses dedupe to one download", async () => {
	const cacheDir = freshCache();
	const before = new Map(hits);
	const results = await Promise.all([
		ensureNativeDownloaded(ensureOptions(cacheDir)),
		ensureNativeDownloaded(ensureOptions(cacheDir)),
		ensureNativeDownloaded(ensureOptions(cacheDir)),
	]);
	assert.ok(results.every((d) => d === results[0]));
	assertSlotIntact(results[0]);
	const key = `${RELEASE_TAG}/${ASSET}`;
	assert.equal(
		(hits.get(key) || 0) - (before.get(key) || 0),
		1,
		"archive downloaded exactly once",
	);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: synchronous child-process downloader fills a cold cache", async () => {
	const cacheDir = freshCache();
	const sidecar = await startSidecarServer();
	try {
		const catalogPath = path.join(fixtureDir, "native-catalog.json");
		fs.writeFileSync(catalogPath, JSON.stringify(fixtureCatalog()));
		const dir = ensureNativeDownloadedSync({
			cacheDir,
			nativeCatalog: catalogPath,
			nativeBaseUrl: sidecar.baseUrl,
			nativePlatformTag: HOST_TAG,
			silent: true,
		});
		assert.equal(dir, path.join(cacheDir, RELEASE_TAG, HOST_TAG));
		assertSlotIntact(dir);
	} finally {
		sidecar.stop();
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("native: downloadNative=false fails actionably on a cold cache", async () => {
	const cacheDir = freshCache();
	const opts = { ...ensureOptions(cacheDir), downloadNative: false };
	await assert.rejects(
		ensureNativeDownloaded(opts),
		(e) =>
			e instanceof Error &&
			/downloading is disabled/.test(e.message) &&
			e.message.includes(cacheDir),
	);
	assert.throws(
		() => ensureNativeDownloadedSync(opts),
		/downloading is disabled/,
	);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: archive sha256 mismatch fails closed and publishes nothing", async () => {
	const cacheDir = freshCache();
	const catalog = fixtureCatalog({ archiveSha256: "0".repeat(64) });
	await assert.rejects(
		ensureNativeDownloaded(ensureOptions(cacheDir, catalog)),
		(e) => e instanceof Error && /sha256 mismatch/.test(e.message),
	);
	const releaseDir = path.join(cacheDir, RELEASE_TAG);
	assert.equal(
		fs.existsSync(path.join(releaseDir, HOST_TAG)),
		false,
		"no slot published on archive mismatch",
	);
	const leftovers = fs.existsSync(releaseDir)
		? fs.readdirSync(releaseDir).filter((n) => n.includes(".part-"))
		: [];
	assert.deepEqual(leftovers, []);
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: extracted file sha256 mismatch fails closed and publishes nothing", async () => {
	const cacheDir = freshCache();
	const catalog = fixtureCatalog({
		fileSha256: { [COMPANION]: "0".repeat(64) },
	});
	await assert.rejects(
		ensureNativeDownloaded(ensureOptions(cacheDir, catalog)),
		(e) =>
			e instanceof Error &&
			new RegExp(`sha256 .*${COMPANION}|${COMPANION} sha256`).test(e.message),
	);
	const releaseDir = path.join(cacheDir, RELEASE_TAG);
	assert.equal(
		fs.existsSync(path.join(releaseDir, HOST_TAG)),
		false,
		"no slot published on file mismatch",
	);
	const leftovers = fs.existsSync(releaseDir)
		? fs.readdirSync(releaseDir).filter((n) => n.includes(".extract-"))
		: [];
	assert.deepEqual(leftovers, [], "staging cleaned up");
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: extractor rejects traversal, symlink, unexpected, duplicate, missing entries", async () => {
	const pin = loadNativeCatalog(fixtureCatalog()).platforms.get(HOST_TAG);
	const goodEntries = Object.entries(SLOT_FILES).map(([name, content]) => ({
		name,
		content,
	}));
	/**
	 * Write `archive` to a temp file and assert extraction rejects.
	 *
	 * @param {Buffer} archive Crafted archive.
	 * @param {RegExp} pattern Expected error text.
	 * @returns {Promise<void>} Resolves when rejection matches.
	 */
	async function expectReject(archive, pattern) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chelsea-extract-"));
		try {
			const archivePath = path.join(dir, "a.tar.gz");
			fs.writeFileSync(archivePath, archive);
			const dest = path.join(dir, "out");
			fs.mkdirSync(dest);
			await assert.rejects(
				extractTarGzSafely(archivePath, dest, pin),
				(e) => e instanceof Error && pattern.test(e.message),
			);
			return { dir, dest };
		} catch (e) {
			fs.rmSync(dir, { recursive: true, force: true });
			throw e;
		}
	}

	// Traversal entry name.
	{
		const archive = makeTarGz([
			...goodEntries,
			{ name: "../evil.txt", content: Buffer.from("evil") },
		]);
		const { dir } = await expectReject(archive, /bare file name|traversal/);
		assert.equal(
			fs.existsSync(path.join(dir, "evil.txt")),
			false,
			"traversal wrote nothing outside the staging dir",
		);
		fs.rmSync(dir, { recursive: true, force: true });
	}
	// Symlink entry.
	await expectReject(
		makeTarGz([
			...goodEntries,
			{ name: "link.so", content: Buffer.alloc(0), type: "2" },
		]),
		/unsupported type/,
	).then(({ dir }) => fs.rmSync(dir, { recursive: true, force: true }));
	// Unexpected extra file.
	await expectReject(
		makeTarGz([
			...goodEntries,
			{ name: "extra.txt", content: Buffer.from("x") },
		]),
		/unexpected file/,
	).then(({ dir }) => fs.rmSync(dir, { recursive: true, force: true }));
	// Duplicate entry.
	await expectReject(
		makeTarGz([...goodEntries, goodEntries[0]]),
		/duplicate/,
	).then(({ dir }) => fs.rmSync(dir, { recursive: true, force: true }));
	// Missing pinned file.
	await expectReject(makeTarGz([goodEntries[0]]), /missing pinned/).then(
		({ dir }) => fs.rmSync(dir, { recursive: true, force: true }),
	);
	// Nested path entry.
	await expectReject(
		makeTarGz([
			...goodEntries,
			{ name: "sub/dir/file.txt", content: Buffer.from("x") },
		]),
		/bare file name|traversal/,
	).then(({ dir }) => fs.rmSync(dir, { recursive: true, force: true }));
});

test("native: explicit addon override bypasses download and platform checks", async () => {
	const fakeAddon = path.join(fixtureDir, "my-build.node");
	fs.writeFileSync(fakeAddon, "user-built addon bytes");
	const cacheDir = freshCache();
	const before = new Map(hits);
	const opts = {
		addon: fakeAddon,
		cacheDir,
		nativeCatalog: fixtureCatalog(),
		nativeBaseUrl: "http://127.0.0.1:1/never-used",
		nativePlatform: "aix",
		nativeArch: "ppc64",
		silent: true,
	};
	assert.equal(await ensureAddonPath(opts), fakeAddon);
	assert.equal(ensureAddonPathSync(opts), fakeAddon);
	let totalDelta = 0;
	for (const [k, v] of hits) totalDelta += v - (before.get(k) || 0);
	assert.equal(totalDelta, 0, "no download for explicit override");
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: unsupported platforms fail clearly before any network", async () => {
	// Unknown OS/arch.
	assert.throws(
		() => detectNativeTag({ nativePlatform: "aix", nativeArch: "ppc64" }),
		(e) =>
			e instanceof Error &&
			/Unsupported platform for the chelsea-core native prebuild/.test(
				e.message,
			) &&
			e.message.includes("aix-ppc64") &&
			e.message.includes("linux-x64-glibc") &&
			e.message.includes("CHELSEA_ADDON"),
	);
	// Linux musl has no prebuild (glibc only).
	assert.throws(
		() =>
			detectNativeTag({
				nativePlatform: "linux",
				nativeArch: "x64",
				nativeLibc: "musl",
			}),
		(e) => e instanceof Error && /musl/.test(e.message),
	);
	// macOS x64 has no prebuild (no pinned ORT x86_64 asset).
	assert.throws(
		() => detectNativeTag({ nativePlatform: "darwin", nativeArch: "x64" }),
		/Unsupported platform/,
	);
	// Ensure rejects unsupported before touching the network.
	const cacheDir = freshCache();
	const before = new Map(hits);
	await assert.rejects(
		ensureNativeDownloaded({
			cacheDir,
			nativeCatalog: fixtureCatalog(),
			nativeBaseUrl: baseUrl,
			nativePlatform: "freebsd",
			nativeArch: "arm64",
			silent: true,
		}),
		/Unsupported platform/,
	);
	let totalDelta = 0;
	for (const [k, v] of hits) totalDelta += v - (before.get(k) || 0);
	assert.equal(totalDelta, 0, "no network for unsupported platform");
	fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("native: local resolution rejects unsupported hosts with tried paths", () => {
	const prevAddon = process.env.CHELSEA_ADDON;
	delete process.env.CHELSEA_ADDON;
	try {
		assert.throws(
			() =>
				resolveLocalAddonPath({
					nativePlatform: "aix",
					nativeArch: "ppc64",
					cacheDir: freshCache(),
				}),
			(e) =>
				e instanceof Error &&
				/Cannot find chelsea_node\.node/.test(e.message) &&
				/Tried:/.test(e.message) &&
				/Unsupported platform/.test(e.message),
		);
	} finally {
		if (prevAddon === undefined) delete process.env.CHELSEA_ADDON;
		else process.env.CHELSEA_ADDON = prevAddon;
	}
});

test("native: catalog validation rejects traversal and bad pins", () => {
	const base = fixtureCatalog();
	const clone = () => JSON.parse(JSON.stringify(base));
	// Traversal file name in slot pins.
	{
		const c = clone();
		c.platforms[HOST_TAG].files[0].file = "../evil.node";
		assert.throws(() => loadNativeCatalog(c), /bare file name/);
	}
	// Archive name must be a bare .tar.gz.
	{
		const c = clone();
		c.platforms[HOST_TAG].asset = "../evil.tar.gz";
		assert.throws(() => loadNativeCatalog(c), /bare file name/);
	}
	{
		const c = clone();
		c.platforms[HOST_TAG].asset = "chelsea-native.tar";
		assert.throws(() => loadNativeCatalog(c), /\.tar\.gz/);
	}
	// Slot must include chelsea_node.node.
	{
		const c = clone();
		c.platforms[HOST_TAG].files = c.platforms[HOST_TAG].files.filter(
			(f) => f.file !== "chelsea_node.node",
		);
		assert.throws(() => loadNativeCatalog(c), /chelsea_node\.node/);
	}
	// Bad digest and bad size.
	{
		const c = clone();
		c.platforms[HOST_TAG].sha256 = "zz";
		assert.throws(() => loadNativeCatalog(c), /64 lowercase hex/);
	}
	{
		const c = clone();
		c.platforms[HOST_TAG].bytes = -1;
		assert.throws(() => loadNativeCatalog(c), /positive integer/);
	}
	// Implausible platform tag key.
	{
		const c = clone();
		c.platforms["../evil"] = c.platforms[HOST_TAG];
		assert.throws(() => loadNativeCatalog(c), /platform tag/);
	}
});

test("native: shipped catalog pins the five desktop platforms", () => {
	const catalog = loadNativeCatalog();
	assert.equal(catalog.tag, "native-v1");
	assert.deepEqual([...catalog.platforms.keys()].sort(), [
		"darwin-arm64",
		"linux-arm64-glibc",
		"linux-x64-glibc",
		"win32-arm64",
		"win32-x64",
	]);
	for (const [tag, pin] of catalog.platforms) {
		assert.equal(pin.asset, `chelsea-native-${tag}.tar.gz`);
		assert.ok(
			pin.files.some((f) => f.file === "chelsea_node.node"),
			`${tag} pins chelsea_node.node`,
		);
	}
});
