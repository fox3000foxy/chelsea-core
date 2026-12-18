'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  ChelseaError,
  resolveAddonPath,
  getEmbeddingDim,
  getAbiVersion,
  syntheticEmbedding,
} = require('../lib/index.cjs');

test('loading: resolveAddonPath honors overrides and env, fails clearly when missing', () => {
  const prev = process.env.CHELSEA_ADDON;
  try {
    delete process.env.CHELSEA_ADDON;
    // Explicit override that does not exist -> clear error naming the path.
    assert.throws(
      () => resolveAddonPath('/no/such/chelsea_node.node'),
      (e) => e instanceof ChelseaError && /Cannot find chelsea_node\.node/.test(e.message)
    );
    process.env.CHELSEA_ADDON = '/no/such/from-env.node';
    assert.throws(() => getEmbeddingDim(), (e) => e instanceof ChelseaError);
    delete process.env.CHELSEA_ADDON;
  } finally {
    if (prev === undefined) delete process.env.CHELSEA_ADDON;
    else process.env.CHELSEA_ADDON = prev;
  }
});

test('loading: default search finds the staged addon when present', () => {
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
  assert.ok(resolved.endsWith(path.join('chelsea_node.node')));
  assert.equal(getEmbeddingDim(), 256);
  assert.equal((getAbiVersion() >> 16) & 0xff, 1);
});

test('syntheticEmbedding: deterministic, dim-correct, finite', () => {
  const a = syntheticEmbedding();
  const b = syntheticEmbedding();
  assert.equal(a.length, 256);
  assert.deepEqual(a, b);
  assert.equal(a[0], 1);
  assert.equal(a[1], 0);
  assert.ok(a.every(Number.isFinite));
  assert.equal(syntheticEmbedding(8).length, 8);
});
