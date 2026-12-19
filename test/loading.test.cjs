"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
	ChelseaError,
	resolveAddonPath,
	getEmbeddingDim,
	getAbiVersion,
	syntheticEmbedding,
} = require("../lib/index.cjs");

test("loading: resolveAddonPath honors overrides and env, fails clearly when missing", () => {
	const prev = process.env.CHELSEA_ADDON;
	try {
		delete process.env.CHELSEA_ADDON;
		// Explicit override that does not exist -> clear error naming the path.
		assert.throws(
			() => resolveAddonPath("/no/such/chelsea_node.node"),
			(e) =>
				e instanceof ChelseaError &&
				/Cannot find chelsea_node\.node/.test(e.message),
		);
		process.env.CHELSEA_ADDON = "/no/such/from-env.node";
		assert.throws(
			() => getEmbeddingDim(),
			(e) => e instanceof ChelseaError,
		);
		delete process.env.CHELSEA_ADDON;
	} finally {
		if (prev === undefined) delete process.env.CHELSEA_ADDON;
		else process.env.CHELSEA_ADDON = prev;
	}
});

test("loading: default search finds the staged addon when present", () => {
	// The repo build stages prebuilds/linux-x64-glibc/chelsea_node.node
	// locally (gitignored). When absent (e.g. fresh checkout), this test
	// documents the expected failure instead of passing silently.
	let resolved;
	try {
		resolved = resolveAddonPath();
	} catch (e) {
		assert.match(e.message, /Cannot find chelsea_node\.node/);
		assert.match(e.message, /Tried:/);
		return;
	}
	assert.ok(resolved.endsWith(path.join("chelsea_node.node")));
	assert.equal(getEmbeddingDim(), 256);
	assert.equal((getAbiVersion() >> 16) & 0xff, 1);
});

test("loading: verified cache slot resolves locally; corrupt cache does not", () => {
	// Universal layout: there are no platform packages. A complete,
	// pin-matching cache slot (native-v1/<tag>/ under the cache root)
	// is picked by the local-only resolveAddonPath with no network.
	// Only resolution is asserted here (no binary load).
	const crypto = require("node:crypto");
	const os = require("node:os");
	const platArch = `${process.platform}-${process.arch}`;
	const tag = process.platform === "linux" ? `${platArch}-glibc` : platArch;
	const [osName, cpuName, libcName] = tag.split("-");
	const addonBytes = Buffer.from("fake addon bytes (resolution test only)");
	const companionBytes = Buffer.from("fake companion bytes");
	/**
	 * @param {Buffer} buf Bytes to hash.
	 * @returns {{ bytes: number, sha256: string }} Pin.
	 */
	const pin = (buf) => ({
		bytes: buf.length,
		sha256: crypto.createHash("sha256").update(buf).digest("hex"),
	});
	const catalog = {
		schema_version: 1,
		download: { tag: "native-v1-test", baseUrl: "" },
		platforms: {
			[tag]: {
				os: osName,
				cpu: cpuName,
				libc: libcName || null,
				asset: `chelsea-native-${tag}.tar.gz`,
				bytes: 10,
				sha256: "0".repeat(64),
				files: [
					{ file: "chelsea_node.node", ...pin(addonBytes) },
					{ file: "libfake.so.2", ...pin(companionBytes) },
				],
			},
		},
	};
	const cacheDir = fs.mkdtempSync(
		path.join(os.tmpdir(), "chelsea-load-cache-"),
	);
	const slotDir = path.join(cacheDir, "native-v1-test", tag);
	const cachedAddon = path.join(slotDir, "chelsea_node.node");
	fs.mkdirSync(slotDir, { recursive: true });
	fs.writeFileSync(cachedAddon, addonBytes);
	fs.writeFileSync(path.join(slotDir, "libfake.so.2"), companionBytes);
	// CI model-backed jobs set CHELSEA_ADDON to their built addon, which
	// correctly wins over every search path. Clear it for these
	// assertions (and restore it afterwards) so the cache path is tested.
	const prevAddonEnv = process.env.CHELSEA_ADDON;
	const options = {
		cacheDir,
		nativeCatalog: catalog,
		nativePlatformTag: tag,
	};
	try {
		delete process.env.CHELSEA_ADDON;
		assert.equal(resolveAddonPath(options), cachedAddon);
		// Corrupt the cache slot (wrong bytes, same names): local
		// resolution must NOT return the corrupt cached addon. It
		// falls through to a dev slot when one is staged, else fails
		// with the clear "Cannot find chelsea_node.node" error.
		fs.writeFileSync(cachedAddon, "corrupt bytes that do not match the pin");
		try {
			const resolved = resolveAddonPath(options);
			assert.notEqual(resolved, cachedAddon);
		} catch (e) {
			assert.match(
				e instanceof Error ? e.message : String(e),
				/Cannot find chelsea_node\.node/,
			);
		}
	} finally {
		if (prevAddonEnv === undefined) delete process.env.CHELSEA_ADDON;
		else process.env.CHELSEA_ADDON = prevAddonEnv;
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("syntheticEmbedding: deterministic, dim-correct, finite", () => {
	const a = syntheticEmbedding();
	const b = syntheticEmbedding();
	assert.equal(a.length, 256);
	assert.deepEqual(a, b);
	assert.equal(a[0], 1);
	assert.equal(a[1], 0);
	assert.ok(a.every(Number.isFinite));
	assert.equal(syntheticEmbedding(8).length, 8);
});
