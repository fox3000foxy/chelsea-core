'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  Chelsea,
  ChelseaSync,
  getEmbeddingDim,
  getAbiVersion,
  syntheticEmbedding,
} = require('../lib/index.cjs');

const MODELS = process.env.CHELSEA_TEST_MODELS;
const SKIP = !(MODELS && fs.existsSync(MODELS)) && 'set CHELSEA_TEST_MODELS to a models directory to run native tests';
const OPTS = { skip: SKIP };
const frame = () => {
  let s = 12345;
  const x = new Float32Array(960);
  for (let i = 0; i < x.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    x[i] = (s / 1073741824 - 1) * 0.1;
  }
  return x;
};

/** Registry lifecycle, shared by both transports (promises or values). */
async function exerciseRegistry(h, isAsync) {
  const call = (p) => (isAsync ? p : Promise.resolve(p));
  assert.equal(await call(h.embeddingCount()), 0);
  assert.deepEqual(await call(h.embeddingList()), []);
  assert.equal(await call(h.selectedEmbedding()), '');

  const t = syntheticEmbedding();
  await call(h.registerEmbedding('alt', t));
  assert.equal(await call(h.embeddingExists('alt')), true);
  assert.equal(await call(h.embeddingExists('nope')), false);
  assert.equal(await call(h.embeddingCount()), 1);
  assert.deepEqual(await call(h.embeddingList()), ['alt']);

  const got = await call(h.getEmbedding('alt'));
  assert.equal(got.length, h.embeddingDim);
  assert.equal(got[0], 1);
  assert.equal(got[1], 0);

  await call(h.selectEmbedding('alt'));
  assert.equal(await call(h.selectedEmbedding()), 'alt');

  // Removing the selected embedding is rejected.
  await assert.rejects(
    isAsync ? h.removeEmbedding('alt') : Promise.resolve().then(() => h.removeEmbedding('alt')),
    /Cannot remove the selected/
  );

  // Direct target clears the recorded selection.
  await call(h.target(t));
  assert.equal(await call(h.selectedEmbedding()), '');

  await call(h.removeEmbedding('alt'));
  assert.equal(await call(h.embeddingExists('alt')), false);
  assert.equal(await call(h.embeddingCount()), 0);
}

test('parity: addon reports embedding dim 256 and ABI major 1', OPTS, () => {
  assert.equal(getEmbeddingDim(), 256);
  const abi = getAbiVersion();
  assert.equal((abi >> 16) & 0xff, 1);
});

test('parity: async registry lifecycle', OPTS, async () => {
  const v = await Chelsea.create(MODELS, syntheticEmbedding());
  try {
    await exerciseRegistry(v, true);
  } finally {
    await v.close();
  }
});

test('parity: sync registry lifecycle', OPTS, () => {
  const v = new ChelseaSync(MODELS, syntheticEmbedding());
  try {
    // exerciseRegistry is async; sync harness errors surface as failures.
    return exerciseRegistry(v, false).finally(() => v.close());
  } catch (e) {
    v.close();
    throw e;
  }
});

test('parity: async stream (50 frames + finish + reset) matches sync output', OPTS, async () => {
  const frames = Array.from({ length: 50 }, frame);
  const sync = new ChelseaSync(MODELS, syntheticEmbedding());
  let syncTotal = 0;
  let syncTail;
  let syncAfterReset;
  try {
    for (const f of frames) syncTotal += sync.process(f).length;
    syncTail = sync.finish();
    syncTotal += syncTail.length;
    assert.equal(sync.finish().length, 0);
    sync.reset();
    syncAfterReset = sync.process(frames[0]);
    assert.ok(syncAfterReset.length >= 0);
  } finally {
    sync.close();
  }

  const v = await Chelsea.create(MODELS, syntheticEmbedding());
  try {
    let total = 0;
    for (const f of frames) {
      const y = await v.process(f);
      assert.ok(y.every(Number.isFinite));
      total += y.length;
    }
    const tail = await v.finish();
    total += tail.length;
    assert.equal(total, syncTotal);
    assert.equal((await v.finish()).length, 0);
    await assert.rejects(v.process(frames[0]), /960/);
    await v.reset();
    assert.deepEqual(await v.process(frames[0]), syncAfterReset);
  } finally {
    await v.close();
  }
});
