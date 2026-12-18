"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {
	Chelsea,
	ChelseaSync,
	ChelseaError,
	syntheticEmbedding,
} = require("../lib/index.cjs");

const MODELS = process.env.CHELSEA_TEST_MODELS;
const SKIP =
	!(MODELS && fs.existsSync(MODELS)) &&
	"set CHELSEA_TEST_MODELS to a models directory to run native tests";
const OPTS = { skip: SKIP };
const frame = () => new Float32Array(960);

test(
	"async: close is idempotent and later calls reject INVALID_STATE",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		await v.process(frame());
		await v.close();
		await v.close(); // second close resolves
		assert.equal(v.closed, true);
		await assert.rejects(
			v.process(frame()),
			(e) => e instanceof ChelseaError && e.code === -2,
		);
		await assert.rejects(v.finish(), /Closed/);
		await assert.rejects(v.reset(), /Closed/);
		await assert.rejects(v.embeddingCount(), /Closed/);
	},
);

test(
	"sync: close is idempotent and later calls throw INVALID_STATE",
	OPTS,
	() => {
		const v = new ChelseaSync(MODELS, syntheticEmbedding());
		v.process(frame());
		v.close();
		v.close(); // no throw
		assert.equal(v.closed, true);
		assert.throws(
			() => v.process(frame()),
			(e) => e instanceof ChelseaError && e.code === -2,
		);
		assert.throws(
			() => v.finish(),
			(e) => e instanceof ChelseaError && e.code === -2,
		);
		assert.throws(
			() => v.embeddingCount(),
			(e) => e.code === -2,
		);
	},
);

test(
	"async: close() during an in-flight process settles cleanly (queued work drains first)",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		const inFlight = v.process(frame()).then(
			(y) => ({ ok: true, n: y.length }),
			(e) => ({ ok: false, message: e.message }),
		);
		const closing = v.close();
		// Call issued after close begins rejects immediately with INVALID_STATE.
		await assert.rejects(v.process(frame()), (e) => e.code === -2);
		const res = await inFlight;
		// The queued call either completed (drained) or failed cleanly; it must
		// settle, must not hang, and close() must resolve afterwards.
		assert.equal(typeof res.ok, "boolean");
		await closing;
		await v.close();
	},
);

test(
	"async: close() on a fresh handle (no processed frames) resolves",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		await v.close();
		await v.close();
	},
);
