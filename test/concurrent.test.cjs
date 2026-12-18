"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {
	Chelsea,
	ChelseaSync,
	syntheticEmbedding,
} = require("../lib/index.cjs");

const MODELS = process.env.CHELSEA_TEST_MODELS;
const SKIP =
	!(MODELS && fs.existsSync(MODELS)) &&
	"set CHELSEA_TEST_MODELS to a models directory to run native tests";
const OPTS = { skip: SKIP };

function frame(seed) {
	let s = seed;
	const x = new Float32Array(960);
	for (let i = 0; i < x.length; i++) {
		s = (s * 1103515245 + 12345) & 0x7fffffff;
		x[i] = (s / 1073741824 - 1) * 0.1;
	}
	return x;
}

test(
	"async: concurrent process() calls on one handle are serialized (== sequential sync)",
	OPTS,
	async () => {
		const frames = Array.from({ length: 10 }, (_, i) => frame(12345 + i));

		// Sequential baseline on the synchronous API.
		const sync = new ChelseaSync(MODELS, syntheticEmbedding());
		let baseline;
		try {
			baseline = frames.map((f) => sync.process(f));
		} finally {
			sync.close();
		}

		// Same frames issued concurrently (no awaits between) on the async API.
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const results = await Promise.all(frames.map((f) => v.process(f)));
			assert.equal(results.length, baseline.length);
			for (let i = 0; i < results.length; i++) {
				assert.equal(
					results[i].length,
					baseline[i].length,
					`frame ${i} length`,
				);
				assert.deepEqual(results[i], baseline[i], `frame ${i} samples`);
				assert.ok(results[i].every(Number.isFinite));
			}
		} finally {
			await v.close();
		}
	},
);

test(
	"async: concurrent mixed calls (process + registry) all settle in issue order",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const t = syntheticEmbedding();
			const jobs = [
				v.registerEmbedding("alt", t),
				v.embeddingCount().then((n) => assert.equal(n, 1)),
				v.process(frame(7)),
				v.embeddingExists("alt").then((b) => assert.equal(b, true)),
				v.selectEmbedding("alt"),
				v.selectedEmbedding().then((s) => assert.equal(s, "alt")),
				v.process(frame(8)),
				v.finish(),
			];
			const settled = await Promise.allSettled(jobs);
			assert.deepEqual(
				settled.map((s) => s.status),
				jobs.map(() => "fulfilled"),
			);
		} finally {
			await v.close();
		}
	},
);

test(
	"async: two independent handles run concurrently and match the sync baseline",
	OPTS,
	async () => {
		const f = frame(99);
		const sync = new ChelseaSync(MODELS, syntheticEmbedding());
		let expected;
		try {
			expected = sync.process(f);
		} finally {
			sync.close();
		}
		const a = await Chelsea.create(MODELS, syntheticEmbedding());
		const b = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const [ya, yb] = await Promise.all([a.process(f), b.process(f)]);
			assert.deepEqual(ya, expected);
			assert.deepEqual(yb, expected);
		} finally {
			await a.close();
			await b.close();
		}
	},
);

test(
	"async: a rejected call does not poison the queue (later calls still run)",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			const bad = v.getEmbedding("nope"); // native rejection
			const good = v.process(frame(3));
			bad.catch(() => {});
			const y = await good;
			assert.ok(y.every(Number.isFinite));
			await assert.rejects(bad, /Unknown embedding/);
		} finally {
			await v.close();
		}
	},
);
