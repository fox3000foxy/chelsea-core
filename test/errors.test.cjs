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
const frame = (n = 960) => new Float32Array(n);

test(
	"async: wrong frame size / non-finite samples reject INVALID_ARGUMENT without queueing",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			await assert.rejects(
				v.process(frame(959)),
				(e) => e instanceof ChelseaError && e.code === -1,
			);
			await assert.rejects(v.process(frame(961)), (e) => e.code === -1);
			await assert.rejects(v.process([0, 0, 0]), (e) => e.code === -1); // not Float32Array
			const nan = frame();
			nan[10] = NaN;
			await assert.rejects(
				v.process(nan),
				(e) => e.code === -1 && /finite/.test(e.message),
			);
			const inf = frame();
			inf[0] = Infinity;
			await assert.rejects(v.process(inf), (e) => e.code === -1);
			// Handle still usable after rejected validation.
			assert.ok((await v.process(frame())).length >= 0);
		} finally {
			await v.close();
		}
	},
);

test(
	"sync: wrong frame size / non-finite samples throw INVALID_ARGUMENT",
	OPTS,
	() => {
		const v = new ChelseaSync(MODELS, syntheticEmbedding());
		try {
			assert.throws(
				() => v.process(frame(959)),
				(e) => e instanceof ChelseaError && e.code === -1,
			);
			const nan = frame();
			nan[3] = NaN;
			assert.throws(
				() => v.process(nan),
				(e) => e.code === -1,
			);
			assert.ok(v.process(frame()) != null);
		} finally {
			v.close();
		}
	},
);

test(
	"async: bad embedding rejects (wrong dim, NaN, duplicate, unknown); handle state preserved",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			await assert.rejects(
				v.registerEmbedding("bad", new Float32Array(255)),
				(e) => e instanceof ChelseaError,
			);
			const nan = syntheticEmbedding();
			nan[5] = NaN;
			await assert.rejects(
				v.registerEmbedding("bad2", nan),
				(e) => e instanceof ChelseaError,
			);
			await assert.rejects(
				v.registerEmbedding("", syntheticEmbedding()),
				(e) => e.code === -1,
			);
			await v.registerEmbedding("alt", syntheticEmbedding());
			await assert.rejects(
				v.registerEmbedding("alt", syntheticEmbedding()),
				/already registered/,
			);
			await assert.rejects(v.getEmbedding("missing"), /Unknown embedding/);
			await assert.rejects(v.removeEmbedding("missing"), /Unknown embedding/);
			// Invalid calls must not mutate registry state.
			assert.equal(await v.embeddingExists("alt"), true);
			assert.equal(await v.embeddingCount(), 1);
		} finally {
			await v.close();
		}
	},
);

test(
	"async: invalid configure rejects and native state errors surface as ChelseaError",
	OPTS,
	async () => {
		const v = await Chelsea.create(MODELS, syntheticEmbedding());
		try {
			await assert.rejects(
				v.configure({ steps: 0 }),
				(e) => e instanceof ChelseaError && e.code === -1,
			);
			await assert.rejects(v.configure({ steps: 9 }), (e) => e.code === -1);
			await assert.rejects(
				v.configure({ pitch: NaN }),
				(e) => e instanceof ChelseaError,
			);
			await assert.rejects(v.configure({ past: -1 }), (e) => e.code === -1);
			// Native-path error: process after finish.
			await v.process(frame());
			await v.finish();
			await assert.rejects(
				v.process(frame()),
				(e) => e instanceof ChelseaError && /960/.test(e.message),
			);
			await v.reset();
			assert.ok((await v.process(frame())) != null);
		} finally {
			await v.close();
		}
	},
);

test(
	"create: bad models path / bad target fail as ChelseaError; sync create throws",
	OPTS,
	async () => {
		await assert.rejects(
			Chelsea.create("/nonexistent/chelsea-models", syntheticEmbedding()),
			(e) => e instanceof ChelseaError,
		);
		await assert.rejects(
			Chelsea.create(MODELS, new Float32Array(255)),
			(e) => e instanceof ChelseaError && e.code === -1,
		);
		assert.throws(
			() =>
				new ChelseaSync("/nonexistent/chelsea-models", syntheticEmbedding()),
			(e) => e instanceof ChelseaError,
		);
		assert.throws(
			() => new ChelseaSync(MODELS, new Float32Array(10)),
			(e) => e instanceof ChelseaError && e.code === -1,
		);
	},
);
