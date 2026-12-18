'use strict';

/**
 * chelsea-core — Node.js binding for the Chelsea Core audio engine.
 *
 * Thin wrapper over the stable `chelsea_audio_*` C ABI (48 kHz mono
 * pipeline) via the `chelsea_node.node` N-API addon. No inference is
 * duplicated in JavaScript; the native library does all DSP/ONNX work.
 *
 * Two APIs over the same addon and the same semantics:
 *
 * - `Chelsea` (asynchronous): each instance owns a worker thread running
 *   the addon. Calls are serialized per handle (FIFO queue), so native
 *   inference never blocks the caller's event loop and concurrent
 *   requests on one handle execute in issue order. Distinct handles use
 *   distinct workers and may run concurrently.
 * - `ChelseaSync` (synchronous): calls the addon directly on the calling
 *   thread. Simple and deterministic, but blocks the event loop for the
 *   duration of each native call — prefer `Chelsea` in servers.
 *
 * Lifecycle: `close()` is mandatory and idempotent on both classes. Any
 * call after close (or while closing) fails with ChelseaError code
 * CHELSEA_ERR_INVALID_STATE (-2).
 *
 * Errors: native failures reject/throw `ChelseaError`, which carries the
 * numeric C ABI code (`code`, mirroring `CHELSEA_ERR_*` in chelsea.h) and
 * the native message. JavaScript-side validation (wrong frame size,
 * non-finite samples, bad options, closed handle, missing addon) uses
 * the same numeric codes.
 *
 * Streaming: `process()` accepts exactly 960 mono Float32 samples at
 * 48 kHz. `finish()` drains with 1.2 s of zero padding (including the
 * synthetic tail); a second `finish()` returns an empty array. Call
 * `reset()` (or configure/target/select, which reset) before reuse after
 * finishing. One handle must be used from one thread at a time; the
 * async class enforces serialization per handle internally.
 */

const path = require('node:path');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');

// Error codes mirror CHELSEA_ERR_* in chelsea.h.
const ChelseaErrorCode = Object.freeze({
  OK: 0,
  INVALID_ARGUMENT: -1,
  INVALID_STATE: -2,
  NOT_FOUND: -3,
  ALREADY_EXISTS: -4,
  INTERNAL: -5,
});

const ERROR_NAMES = {
  [ChelseaErrorCode.INVALID_ARGUMENT]: 'invalid argument',
  [ChelseaErrorCode.INVALID_STATE]: 'invalid state',
  [ChelseaErrorCode.NOT_FOUND]: 'not found',
  [ChelseaErrorCode.ALREADY_EXISTS]: 'already exists',
  [ChelseaErrorCode.INTERNAL]: 'internal error',
};

/** Samples per `process()` frame (960 mono samples @ 48 kHz). */
const FRAME_SAMPLES = 960;

class ChelseaError extends Error {
  constructor(code, message, options) {
    const name = ERROR_NAMES[code] || 'error';
    super(message ? `Chelsea ${name} (${code}): ${message}` : `Chelsea ${name} (${code})`);
    this.name = 'ChelseaError';
    this.code = code;
    this.errorName = name;
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

function wrapNativeError(e) {
  if (e instanceof ChelseaError) return e;
  const code = e && typeof e.code === 'number' ? e.code : ChelseaErrorCode.INTERNAL;
  const message = e && e.message ? e.message : String(e);
  return new ChelseaError(code, message, { cause: e });
}

// --- Addon loading -------------------------------------------------------
//
// Search order (first existing file wins):
//   1. explicit override (`options.addon` / argument)
//   2. $CHELSEA_ADDON
//   3. prebuilds/<platform>-<arch>-glibc/chelsea_node.node (Linux only)
//      prebuilds/<platform>-<arch>/chelsea_node.node
//   4. build/Release/chelsea_node.node (package-local build-from-source)
//   5. <package>/chelsea_node.node
// Only the platform matching the host running this code is ever loaded.
// This package ships a Linux x86_64 prebuild; there are NO prebuilt
// Windows or Android binaries (Android uses the separate Kotlin/JNI
// binding, not Node). Build from source to get a binary for other
// platforms — see README.md, "Building the native module".

function explicitOverride(override) {
  if (typeof override === 'string') return override;
  if (override && typeof override === 'object' && typeof override.addon === 'string') return override.addon;
  return process.env.CHELSEA_ADDON || null;
}

function candidateAddonPaths() {
  const tried = [];
  const push = (p) => { if (p && !tried.includes(p)) tried.push(path.resolve(p)); };
  const prebuilds = path.join(__dirname, '..', 'prebuilds');
  const platArch = `${process.platform}-${process.arch}`;
  if (process.platform === 'linux') push(path.join(prebuilds, `${platArch}-glibc`, 'chelsea_node.node'));
  push(path.join(prebuilds, platArch, 'chelsea_node.node'));
  push(path.join(__dirname, '..', 'build', 'Release', 'chelsea_node.node'));
  push(path.join(__dirname, '..', 'chelsea_node.node'));
  return tried;
}

function resolveAddonPath(override) {
  // An explicit override (option or $CHELSEA_ADDON) MUST exist — silently
  // falling through to a different binary would hide configuration errors.
  const explicit = explicitOverride(override);
  if (explicit) {
    const abs = path.resolve(explicit);
    if (fs.existsSync(abs)) return abs;
    throw new ChelseaError(
      ChelseaErrorCode.INTERNAL,
      `Cannot find chelsea_node.node at ${abs} (explicit override / CHELSEA_ADDON). ` +
        'Build it from source (README.md, "Building the native module") or unset the override.'
    );
  }
  const candidates = candidateAddonPaths();
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  throw new ChelseaError(
    ChelseaErrorCode.INTERNAL,
    `Cannot find chelsea_node.node. Tried: ${candidates.join(', ')}. ` +
      'Set CHELSEA_ADDON to a built chelsea_node.node or build from source ' +
      '(README.md, "Building the native module"); no prebuilt binary is ' +
      `shipped for ${process.platform}-${process.arch} beyond the Linux convention above.`
  );
}

const addonCache = new Map();
function loadAddon(addonPath) {
  if (!addonCache.has(addonPath)) {
    let addon;
    try {
      addon = require(addonPath); // eslint-disable-line global-require
    } catch (e) {
      throw new ChelseaError(
        ChelseaErrorCode.INTERNAL,
        `Cannot load native addon at ${addonPath}: ${e.message} ` +
          '(its libchelsea/onnxruntime dependencies must sit next to it; ' +
          'see README.md, "Building the native module")',
        { cause: e }
      );
    }
    addonCache.set(addonPath, addon);
  }
  return addonCache.get(addonPath);
}

function dimFromAddon(addon) {
  // chelsea_embedding_dim() via the addon; 256 is the current model-pack
  // dimension and the fallback for addons built before this export existed.
  return addon && typeof addon.embeddingDim === 'function' ? addon.embeddingDim() : 256;
}

function abiFromAddon(addon) {
  // chelsea_abi_version() packed (major<<16)|(minor<<8)|patch; 0x00010000
  // is ABI 1.0.0, the fallback for older addons without the export.
  return addon && typeof addon.abiVersion === 'function' ? addon.abiVersion() : 0x10000;
}

/** Resolve the addon path (see search order above) or throw ChelseaError. */
function getEmbeddingDim(addonOverride) {
  return dimFromAddon(loadAddon(resolveAddonPath(addonOverride)));
}

/** Packed ABI version ((major<<16)|(minor<<8)|patch) reported by the addon. */
function getAbiVersion(addonOverride) {
  return abiFromAddon(loadAddon(resolveAddonPath(addonOverride)));
}

/**
 * Deterministic synthetic embedding (index 0 = 1.0, rest 0.0) for
 * tests/examples only — never a real speaker embedding.
 */
function syntheticEmbedding(dim = 256) {
  const values = new Float32Array(dim);
  if (dim > 0) values[0] = 1.0;
  return values;
}

// --- Validation (mirrors the C ABI checks; native re-validates) ---------

function invalidArg(message) {
  return new ChelseaError(ChelseaErrorCode.INVALID_ARGUMENT, message);
}

function assertModels(models) {
  if (typeof models !== 'string' || models.length === 0) {
    throw invalidArg('Models path must be a non-empty string');
  }
}

function assertFloat32Array(value, expected, what) {
  if (!(value instanceof Float32Array) || value.length !== expected) {
    const got = value && typeof value.length === 'number'
      ? `${value.constructor ? value.constructor.name : typeof value}(${value.length})`
      : typeof value;
    throw invalidArg(`Invalid Float32Array length or type: ${what} must be a Float32Array of exactly ${expected} samples (got ${got})`);
  }
  for (let i = 0; i < value.length; i++) {
    if (!Number.isFinite(value[i])) {
      throw invalidArg(`${what} must contain only finite values (index ${i} is ${value[i]})`);
    }
  }
}

function assertName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw invalidArg('Embedding name must be a non-empty string');
  }
}

function normalizeConfigure(c = {}) {
  if (c === null || typeof c !== 'object') throw invalidArg('Invalid audio configuration: options must be an object');
  const o = {
    steps: c.steps ?? 2,
    past: c.past ?? 8,
    future: c.future ?? 4,
    pitch: c.pitch ?? 0,
    pre: c.pre ?? true,
    post: c.post ?? true,
    vc: c.vc ?? true,
    preStrength: c.preStrength ?? 1,
    postStrength: c.postStrength ?? 1,
  };
  const bad = (msg) => { throw invalidArg(`Invalid audio configuration: ${msg}`); };
  if (!Number.isInteger(o.steps) || o.steps < 1 || o.steps > 8) bad(`steps must be an integer in 1..8 (got ${o.steps})`);
  if (!Number.isInteger(o.past) || o.past < 0 || o.past > 30) bad(`past must be an integer in 0..30 (got ${o.past})`);
  if (!Number.isInteger(o.future) || o.future < 0 || o.future > 30) bad(`future must be an integer in 0..30 (got ${o.future})`);
  if (typeof o.pitch !== 'number' || !Number.isFinite(o.pitch) || Math.abs(o.pitch) > 12) bad(`pitch must be finite with |pitch| <= 12 (got ${o.pitch})`);
  if (typeof o.preStrength !== 'number' || !Number.isFinite(o.preStrength)) bad(`preStrength must be finite (got ${o.preStrength})`);
  if (typeof o.postStrength !== 'number' || !Number.isFinite(o.postStrength)) bad(`postStrength must be finite (got ${o.postStrength})`);
  return [o.steps, o.past, o.future, o.pitch, !!o.pre, !!o.post, !!o.vc, o.preStrength, o.postStrength];
}

/** Shared method bodies, parameterized by the transport (sync/async). */
function registryMethods(self, call) {
  return {
    registerEmbedding(name, values, overwrite = false) {
      assertName(name);
      assertFloat32Array(values, self.embeddingDim, 'Embedding');
      return call('registerEmbedding', name, values, !!overwrite);
    },
    embeddingExists(name) {
      assertName(name);
      return call('embeddingExists', name);
    },
    embeddingCount() {
      return call('embeddingCount');
    },
    embeddingList() {
      return call('embeddingList');
    },
    getEmbedding(name) {
      assertName(name);
      return call('getEmbedding', name);
    },
    selectedEmbedding() {
      return call('selectedEmbedding');
    },
    removeEmbedding(name) {
      assertName(name);
      return call('removeEmbedding', name);
    },
    selectEmbedding(name) {
      assertName(name);
      return call('selectEmbedding', name);
    },
  };
}

// --- Synchronous API (direct addon calls on the calling thread) ----------

class ChelseaSync {
  constructor(models, target, options = {}) {
    assertModels(models);
    this.addonPath = resolveAddonPath(options.addon);
    const addon = loadAddon(this.addonPath);
    this._addon = addon;
    this.embeddingDim = dimFromAddon(addon);
    this.abiVersion = abiFromAddon(addon);
    assertFloat32Array(target, this.embeddingDim, 'Target embedding');
    this._closed = false;
    this._handle = null;
    try {
      this._handle = addon.create(path.resolve(models), target);
    } catch (e) {
      throw wrapNativeError(e);
    }
    Object.assign(this, registryMethods(this, (op, ...args) => this._invoke(op, ...args)));
  }

  get closed() {
    return this._closed;
  }

  _ensureOpen() {
    if (this._closed || !this._handle) {
      throw new ChelseaError(ChelseaErrorCode.INVALID_STATE, 'Closed ChelseaSync handle');
    }
  }

  _invoke(op, ...args) {
    this._ensureOpen();
    try {
      return this._addon[op](this._handle, ...args);
    } catch (e) {
      throw wrapNativeError(e);
    }
  }

  process(frame) {
    assertFloat32Array(frame, FRAME_SAMPLES, 'Audio frame');
    return this._invoke('process', frame);
  }

  finish() {
    return this._invoke('finish');
  }

  reset() {
    return this._invoke('reset');
  }

  configure(options = {}) {
    return this._invoke('configure', ...normalizeConfigure(options));
  }

  /** Enable adaptive pitch with a CREPE model path; null/'' disables. */
  adaptive(model = null) {
    return this._invoke('adaptive', model ? String(model) : '');
  }

  /** Direct target API: load `target` and clear the registry selection. */
  setTarget(target) {
    assertFloat32Array(target, this.embeddingDim, 'Target embedding');
    return this._invoke('target', target);
  }

  /** Alias of setTarget(), kept from the original Node binding. */
  target(values) {
    return this.setTarget(values);
  }

  /** Idempotent. Releases the native handle exactly once. */
  close() {
    if (this._closed) return;
    this._closed = true;
    const h = this._handle;
    this._handle = null;
    if (h) {
      try { this._addon.close(h); } catch { /* handle already gone */ }
    }
  }
}

// --- Asynchronous API (worker thread, serialized per handle) -------------

class Chelsea {
  /** Internal: use `Chelsea.create()`. */
  constructor(addonPath, embeddingDim, abiVersion) {
    this.addonPath = addonPath;
    this.embeddingDim = embeddingDim;
    this.abiVersion = abiVersion;
    this._worker = new Worker(path.join(__dirname, 'worker.cjs'), {
      workerData: { addon: addonPath },
    });
    this._pending = new Map();
    this._nextId = 0;
    this._tail = Promise.resolve();
    this._closed = false;
    this._closing = null;
    this._worker.on('message', ({ id, result, error }) => {
      const pending = this._pending.get(id);
      if (!pending) return;
      this._pending.delete(id);
      if (error) pending.reject(new ChelseaError(
        typeof error.code === 'number' ? error.code : ChelseaErrorCode.INTERNAL,
        error.message || 'native call failed'
      ));
      else pending.resolve(result);
    });
    const fail = (e) => {
      this._closed = true;
      const err = e instanceof ChelseaError
        ? e
        : new ChelseaError(ChelseaErrorCode.INTERNAL, `Worker failed: ${e && e.message ? e.message : e}`, { cause: e });
      for (const pending of this._pending.values()) pending.reject(err);
      this._pending.clear();
    };
    this._worker.on('error', fail);
    this._worker.on('exit', (code) => {
      if (!this._closed) fail(new Error(`Worker exited with code ${code}`));
    });
    const registry = registryMethods(this, (op, ...args) => this._enqueue(op, args));
    // Async contract: validation failures reject rather than throw sync.
    for (const name of Object.keys(registry)) {
      const fn = registry[name];
      registry[name] = (...args) => {
        try {
          return fn(...args);
        } catch (e) {
          return Promise.reject(e);
        }
      };
    }
    Object.assign(this, registry);
  }

  /**
   * Create a handle. Loads the addon on this thread first (fast failure
   * on a missing binary, and to learn the embedding dimension), then
   * creates the native handle inside the worker.
   */
  static async create(models, target, options = {}) {
    assertModels(models);
    const addonPath = resolveAddonPath(options.addon);
    const addon = loadAddon(addonPath);
    const embeddingDim = dimFromAddon(addon);
    assertFloat32Array(target, embeddingDim, 'Target embedding');
    const v = new Chelsea(addonPath, embeddingDim, abiFromAddon(addon));
    try {
      await v._dispatch('create', [path.resolve(models), target]);
    } catch (e) {
      v._closed = true;
      await v._worker.terminate().catch(() => {});
      throw wrapNativeError(e);
    }
    return v;
  }

  get closed() {
    return this._closed;
  }

  _dispatch(op, args) {
    return new Promise((resolve, reject) => {
      const id = ++this._nextId;
      this._pending.set(id, { resolve, reject });
      try {
        this._worker.postMessage({ id, op, args });
      } catch (e) {
        this._pending.delete(id);
        reject(e);
      }
    });
  }

  // Serialize: each call runs only after all previously issued calls on
  // this handle have settled, in issue (FIFO) order.
  _enqueue(op, args) {
    if (this._closed) {
      return Promise.reject(new ChelseaError(ChelseaErrorCode.INVALID_STATE, 'Closed engine'));
    }
    const p = this._tail.then(() => this._dispatch(op, args));
    this._tail = p.then(() => undefined, () => undefined);
    return p;
  }

  process(frame) {
    // Validate synchronously so bad frames reject without entering the queue.
    try {
      assertFloat32Array(frame, FRAME_SAMPLES, 'Audio frame');
    } catch (e) {
      return Promise.reject(e);
    }
    return this._enqueue('process', [frame]);
  }

  finish() {
    return this._enqueue('finish', []);
  }

  reset() {
    return this._enqueue('reset', []);
  }

  configure(options = {}) {
    let args;
    try {
      args = normalizeConfigure(options);
    } catch (e) {
      return Promise.reject(e);
    }
    return this._enqueue('configure', args);
  }

  /** Enable adaptive pitch with a CREPE model path; null/'' disables. */
  adaptive(model = null) {
    return this._enqueue('adaptive', [model ? String(model) : '']);
  }

  /** Direct target API: load `target` and clear the registry selection. */
  setTarget(target) {
    try {
      assertFloat32Array(target, this.embeddingDim, 'Target embedding');
    } catch (e) {
      return Promise.reject(e);
    }
    return this._enqueue('target', [target]);
  }

  /** Alias of setTarget(), kept from the original Node binding. */
  target(values) {
    return this.setTarget(values);
  }

  /**
   * Idempotent. Marks the handle closed immediately (new calls reject
   * with INVALID_STATE), waits for already-queued calls to settle, then
   * destroys the native handle and terminates the worker. Concurrent
   * close() calls return the same promise.
   */
  close() {
    if (this._closing) return this._closing;
    this._closed = true;
    this._closing = (async () => {
      try {
        await this._tail;
        await this._dispatch('close', []).catch(() => {});
      } finally {
        await this._worker.terminate().catch(() => {});
      }
    })();
    return this._closing;
  }
}

/** Factory: `await createChelsea(models, target, options)` === `Chelsea.create(...)`. */
async function createChelsea(models, target, options) {
  return Chelsea.create(models, target, options);
}

/** Factory: `createChelseaSync(models, target, options)` === `new ChelseaSync(...)`. */
function createChelseaSync(models, target, options) {
  return new ChelseaSync(models, target, options);
}

module.exports = {
  Chelsea,
  ChelseaSync,
  ChelseaError,
  ChelseaErrorCode,
  FRAME_SAMPLES,
  createChelsea,
  createChelseaSync,
  resolveAddonPath,
  getEmbeddingDim,
  getAbiVersion,
  syntheticEmbedding,
};
