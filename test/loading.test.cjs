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

test("loading: optional platform package wins over local slot when installed", () => {
	// Simulate an installed platform optional package (0.1.1 layout) by
	// staging a minimal chelsea-core-<host-tag> package in the repo
	// node_modules, where require.resolve from lib/index.cjs finds it.
	// Only resolution is asserted here (no binary load), and the fake
	// package is removed afterwards.
	const platArch = `${process.platform}-${process.arch}`;
	const tag = process.platform === "linux" ? `${platArch}-glibc` : platArch;
	if (
		![
			"linux-x64-glibc",
			"linux-arm64-glibc",
			"darwin-arm64",
			"win32-x64",
			"win32-arm64",
		].includes(tag)
	) {
		return; // hosts without a 0.1.1 platform package
	}
	const fakeRoot = path.join(
		__dirname,
		"..",
		"node_modules",
		`chelsea-core-${tag}`,
	);
	const fakeAddon = path.join(fakeRoot, "prebuilds", tag, "chelsea_node.node");
	const existedBefore = fs.existsSync(fakeRoot);
	if (existedBefore) return; // real installation present; do not disturb it
	// CI model-backed jobs set CHELSEA_ADDON to their built addon, which
	// correctly wins over every search path. Clear it for this assertion
	// (and restore it afterwards) so the optional-package path is tested.
	const prevAddonEnv = process.env.CHELSEA_ADDON;
	try {
		delete process.env.CHELSEA_ADDON;
		fs.mkdirSync(path.dirname(fakeAddon), { recursive: true });
		fs.writeFileSync(
			path.join(fakeRoot, "package.json"),
			JSON.stringify({ name: `chelsea-core-${tag}`, version: "0.1.1" }),
		);
		fs.writeFileSync(fakeAddon, "not a real binary (resolution test only)");
		assert.equal(resolveAddonPath(), fakeAddon);
	} finally {
		if (prevAddonEnv === undefined) delete process.env.CHELSEA_ADDON;
		else process.env.CHELSEA_ADDON = prevAddonEnv;
		fs.rmSync(fakeRoot, { recursive: true, force: true });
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
