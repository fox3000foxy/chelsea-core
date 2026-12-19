"use strict";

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

const path = require("node:path");
const fs = require("node:fs");
const { Worker } = require("node:worker_threads");

// Errors/validation live in lib/errors.cjs so the stream and WAV adapters
// (lib/stream.cjs, lib/wav.cjs) share one ChelseaError class and the same
// validation messages without a circular require.
const {
	ChelseaError,
	ChelseaErrorCode,
	FRAME_SAMPLES,
	wrapNativeError,
	invalidArg,
	assertModels,
	assertFloat32Array,
	assertName,
} = require("./errors.cjs");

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

/**
 * Resolve the explicit addon override, if any.
 *
 * @param {string | { addon?: string } | undefined} override
 *   Explicit path or options object carrying one.
 * @returns {string | null} The override path, `$CHELSEA_ADDON`, or null.
 */
function explicitOverride(override) {
	if (typeof override === "string") return override;
	if (
		override &&
		typeof override === "object" &&
		typeof override.addon === "string"
	)
		return override.addon;
	return process.env.CHELSEA_ADDON || null;
}

/**
 * Candidate addon paths for the host platform (see search order above).
 *
 * @returns {string[]} Absolute candidate paths, in priority order.
 */
function candidateAddonPaths() {
	/** @type {string[]} */
	const tried = [];
	/**
	 * @param {string} p Candidate path.
	 * @returns {void}
	 */
	const push = (p) => {
		if (p && !tried.includes(p)) tried.push(path.resolve(p));
	};
	const prebuilds = path.join(__dirname, "..", "prebuilds");
	const platArch = `${process.platform}-${process.arch}`;
	if (process.platform === "linux")
		push(path.join(prebuilds, `${platArch}-glibc`, "chelsea_node.node"));
	push(path.join(prebuilds, platArch, "chelsea_node.node"));
	push(path.join(__dirname, "..", "build", "Release", "chelsea_node.node"));
	push(path.join(__dirname, "..", "chelsea_node.node"));
	return tried;
}

/**
 * Resolve the `chelsea_node.node` path or throw ChelseaError.
 *
 * @param {string | { addon?: string } | undefined} override
 *   Explicit path or options object; when given it MUST exist.
 * @returns {string} Absolute path of an existing addon binary.
 * @throws {ChelseaError} INVALID/INTERNAL when no candidate exists.
 * @example
 * ```js
 * const p = resolveAddonPath(); // honours $CHELSEA_ADDON, then prebuilds/
 * ```
 */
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
				'Build it from source (README.md, "Building the native module") or unset the override.',
		);
	}
	const candidates = candidateAddonPaths();
	for (const cand of candidates) {
		if (fs.existsSync(cand)) return cand;
	}
	throw new ChelseaError(
		ChelseaErrorCode.INTERNAL,
		`Cannot find chelsea_node.node. Tried: ${candidates.join(", ")}. ` +
			"Set CHELSEA_ADDON to a built chelsea_node.node or build from source " +
			'(README.md, "Building the native module"); no prebuilt binary is ' +
			`shipped for ${process.platform}-${process.arch} beyond the Linux convention above.`,
	);
}

/**
 * Native addon surface used by this binding.
 *
 * @typedef {object} ChelseaAddon
 * @property {(models: string, target: Float32Array) => unknown} create
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} process
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} finish
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} reset
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} configure
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} adaptive
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} target
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} close
 * @property {(() => number) | undefined} [embeddingDim]
 * @property {(() => number) | undefined} [abiVersion]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [registerEmbedding]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [embeddingExists]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [embeddingCount]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [embeddingList]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [getEmbedding]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [selectedEmbedding]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [removeEmbedding]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [selectEmbedding]
 * @property {(handle: unknown, ...args: Array<unknown>) => unknown} [registerEmbeddingFile]
 * @property {(path: string) => unknown} [loadEmbeddingFile]
 * @property {(path: string) => unknown} [inspectEmbeddingFile]
 */

/** @type {Map<string, ChelseaAddon>} */
const addonCache = new Map();
/**
 * Load (and cache) the native addon at `addonPath`.
 *
 * @param {string} addonPath Absolute path returned by resolveAddonPath().
 * @returns {ChelseaAddon} The addon module (`create`, `process`, …).
 * @throws {ChelseaError} INTERNAL when the binary cannot be loaded.
 */
function loadAddon(addonPath) {
	if (!addonCache.has(addonPath)) {
		/** @type {ChelseaAddon} */
		let addon;
		try {
			addon = require(addonPath);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Cannot load native addon at ${addonPath}: ${msg} ` +
					"(its libchelsea/onnxruntime dependencies must sit next to it; " +
					'see README.md, "Building the native module")',
				{ cause: e },
			);
		}
		addonCache.set(addonPath, addon);
	}
	return /** @type {ChelseaAddon} */ (addonCache.get(addonPath));
}

/**
 * Embedding dimension reported by the addon (256 fallback).
 *
 * @param {ChelseaAddon} addon Loaded addon module.
 * @returns {number} Speaker-embedding dimension.
 */
function dimFromAddon(addon) {
	// chelsea_embedding_dim() via the addon; 256 is the current model-pack
	// dimension and the fallback for addons built before this export existed.
	return addon && typeof addon.embeddingDim === "function"
		? addon.embeddingDim()
		: 256;
}

/**
 * Packed ABI version reported by the addon (0x00010000 fallback).
 *
 * @param {ChelseaAddon} addon Loaded addon module.
 * @returns {number} Packed `(major<<16)|(minor<<8)|patch` version.
 */
function abiFromAddon(addon) {
	// chelsea_abi_version() packed (major<<16)|(minor<<8)|patch; 0x00010000
	// is ABI 1.0.0, the fallback for older addons without the export.
	return addon && typeof addon.abiVersion === "function"
		? addon.abiVersion()
		: 0x10000;
}

/**
 * Speaker-embedding dimension reported by the loaded addon.
 *
 * @param {string | { addon?: string } | undefined} [addonOverride]
 *   Optional explicit addon path / options (see resolveAddonPath).
 * @returns {number} Embedding dimension (256 for the current models).
 * @throws {ChelseaError} When no addon can be found or loaded.
 * @example
 * ```js
 * const dim = getEmbeddingDim(); // 256
 * ```
 */
function getEmbeddingDim(addonOverride) {
	return dimFromAddon(loadAddon(resolveAddonPath(addonOverride)));
}

/**
 * Packed ABI version `(major<<16)|(minor<<8)|patch` from the addon.
 *
 * @param {string | { addon?: string } | undefined} [addonOverride]
 *   Optional explicit addon path / options (see resolveAddonPath).
 * @returns {number} Packed ABI version (e.g. `0x00010000` for 1.0.0).
 * @throws {ChelseaError} When no addon can be found or loaded.
 */
function getAbiVersion(addonOverride) {
	return abiFromAddon(loadAddon(resolveAddonPath(addonOverride)));
}

/**
 * Deterministic synthetic embedding for tests/examples only.
 *
 * Index 0 is 1.0 and the rest are 0.0 — never a real speaker embedding
 * and never suitable for conversion quality.
 *
 * @param {number} [dim=256] Embedding dimension to allocate.
 * @returns {Float32Array} Finite synthetic embedding of length `dim`.
 * @example
 * ```js
 * const target = syntheticEmbedding(); // Float32Array(256), target[0] === 1
 * ```
 */
function syntheticEmbedding(dim = 256) {
	const values = new Float32Array(dim);
	if (dim > 0) values[0] = 1.0;
	return values;
}

// --- Configure validation (mirrors the C ABI checks; native re-validates) -
// Other validation helpers (frame/embedding/models/name) live in
// lib/errors.cjs and are imported above.

/**
 * Validate + normalize `configure()` options into addon arguments.
 *
 * @param {{ steps?: unknown, past?: unknown, future?: unknown, pitch?: unknown, pre?: unknown, post?: unknown, vc?: unknown, preStrength?: unknown, postStrength?: unknown } | null} [c]
 *   Options (`steps` 1..8, `past`/`future` 0..30, `pitch` finite with
 *   |pitch| ≤ 12, stage booleans, strengths).
 * @returns {Array<unknown>} Positional addon arguments.
 * @throws {ChelseaError} INVALID_ARGUMENT on any out-of-range option.
 */
function normalizeConfigure(c = {}) {
	if (c === null || typeof c !== "object")
		throw invalidArg("Invalid audio configuration: options must be an object");
	const o = {
		steps: /** @type {number} */ (c.steps ?? 2),
		past: /** @type {number} */ (c.past ?? 8),
		future: /** @type {number} */ (c.future ?? 4),
		pitch: /** @type {number} */ (c.pitch ?? 0),
		pre: c.pre ?? true,
		post: c.post ?? true,
		vc: c.vc ?? true,
		preStrength: /** @type {number} */ (c.preStrength ?? 1),
		postStrength: /** @type {number} */ (c.postStrength ?? 1),
	};
	/**
	 * @param {string} msg Sub-message.
	 * @returns {never} Always throws.
	 */
	const bad = (msg) => {
		throw invalidArg(`Invalid audio configuration: ${msg}`);
	};
	if (!Number.isInteger(o.steps) || o.steps < 1 || o.steps > 8)
		bad(`steps must be an integer in 1..8 (got ${o.steps})`);
	if (!Number.isInteger(o.past) || o.past < 0 || o.past > 30)
		bad(`past must be an integer in 0..30 (got ${o.past})`);
	if (!Number.isInteger(o.future) || o.future < 0 || o.future > 30)
		bad(`future must be an integer in 0..30 (got ${o.future})`);
	if (
		typeof o.pitch !== "number" ||
		!Number.isFinite(o.pitch) ||
		Math.abs(o.pitch) > 12
	)
		bad(`pitch must be finite with |pitch| <= 12 (got ${o.pitch})`);
	if (typeof o.preStrength !== "number" || !Number.isFinite(o.preStrength))
		bad(`preStrength must be finite (got ${o.preStrength})`);
	if (typeof o.postStrength !== "number" || !Number.isFinite(o.postStrength))
		bad(`postStrength must be finite (got ${o.postStrength})`);
	return [
		o.steps,
		o.past,
		o.future,
		o.pitch,
		!!o.pre,
		!!o.post,
		!!o.vc,
		o.preStrength,
		o.postStrength,
	];
}

/**
 * Shared registry method bodies, parameterized by transport.
 *
 * Sync: backed by `_invoke` (throws). Async: backed by `_enqueue`
 * (rejects), with validation failures converted to rejections.
 *
 * @typedef {object} RegistryMethods
 * @property {(name: string, values: Float32Array, overwrite?: boolean) => unknown} registerEmbedding
 * @property {(name: string) => unknown} embeddingExists
 * @property {() => unknown} embeddingCount
 * @property {() => unknown} embeddingList
 * @property {(name: string) => unknown} getEmbedding
 * @property {() => unknown} selectedEmbedding
 * @property {(name: string) => unknown} removeEmbedding
 * @property {(name: string) => unknown} selectEmbedding
 * @property {(name: string, file: string, options?: { sha256?: string, overwrite?: boolean }) => unknown} registerEmbeddingFile
 *
 * @param {{ embeddingDim: number }} self Owning handle.
 * @param {(op: string, ...args: Array<unknown>) => unknown} call
 *   Transport dispatcher (`_invoke` or `_enqueue` bound to the handle).
 * @returns {RegistryMethods} Registry methods to assign onto the handle.
 */
function registryMethods(self, call) {
	return {
		registerEmbedding(name, values, overwrite = false) {
			assertName(name);
			assertFloat32Array(values, self.embeddingDim, "Embedding");
			return call("registerEmbedding", name, values, !!overwrite);
		},
		embeddingExists(name) {
			assertName(name);
			return call("embeddingExists", name);
		},
		embeddingCount() {
			return call("embeddingCount");
		},
		embeddingList() {
			return call("embeddingList");
		},
		getEmbedding(name) {
			assertName(name);
			return call("getEmbedding", name);
		},
		selectedEmbedding() {
			return call("selectedEmbedding");
		},
		removeEmbedding(name) {
			assertName(name);
			return call("removeEmbedding", name);
		},
		selectEmbedding(name) {
			assertName(name);
			return call("selectEmbedding", name);
		},
		registerEmbeddingFile(name, file, options = {}) {
			assertName(name);
			if (typeof file !== "string" || file.length === 0)
				throw invalidArg("Embedding file path must be a non-empty string");
			if (!options || typeof options !== "object")
				throw invalidArg(
					"Invalid embedding file options: options must be an object",
				);
			const sha256 = String(options.sha256 ?? "");
			if (sha256 && !/^[0-9a-f]{64}$/.test(sha256))
				throw invalidArg(
					"Invalid embedding sha256: expected 64 lowercase hex characters",
				);
			return call(
				"registerEmbeddingFile",
				name,
				path.resolve(file),
				sha256,
				!!options.overwrite,
			);
		},
	};
}

// --- Synchronous API (direct addon calls on the calling thread) ----------

/**
 * Synchronous handle: calls the addon directly on the calling thread.
 *
 * Simpler and deterministic, but blocks the event loop for the duration
 * of each inference call. One handle must be used from one thread at a
 * time. `close()` is idempotent; calls after close throw
 * `ChelseaError` INVALID_STATE (-2).
 *
 * @example
 * ```js
 * const { ChelseaSync, syntheticEmbedding } = require('chelsea-core');
 * const s = new ChelseaSync('path/to/models', syntheticEmbedding());
 * try {
 *   const y = s.process(new Float32Array(960));
 *   const tail = s.finish();
 * } finally {
 *   s.close(); // idempotent
 * }
 * ```
 */
class ChelseaSync {
	/**
	 * @param {string} models Path to the models directory.
	 * @param {Float32Array} target Direct target embedding (exact dim, finite).
	 * @param {{ addon?: string }} [options] Optional addon override.
	 * @throws {ChelseaError} INVALID_ARGUMENT on bad models/target;
	 *   INTERNAL when the addon cannot be found/loaded or create fails.
	 */
	constructor(models, target, options = {}) {
		assertModels(models);
		this.addonPath = resolveAddonPath(options.addon);
		const addon = loadAddon(this.addonPath);
		this._addon = addon;
		this.embeddingDim = dimFromAddon(addon);
		this.abiVersion = abiFromAddon(addon);
		assertFloat32Array(target, this.embeddingDim, "Target embedding");
		this._closed = false;
		this._handle = null;
		try {
			this._handle = addon.create(path.resolve(models), target);
		} catch (e) {
			throw wrapNativeError(e);
		}
		Object.assign(
			this,
			registryMethods(this, (op, ...args) => this._invoke(op, ...args)),
		);
	}

	/** True once close() has begun; calls then throw INVALID_STATE. */
	get closed() {
		return this._closed;
	}

	/**
	 * @returns {void}
	 * @throws {ChelseaError} INVALID_STATE when the handle is closed.
	 */
	_ensureOpen() {
		if (this._closed || !this._handle) {
			throw new ChelseaError(
				ChelseaErrorCode.INVALID_STATE,
				"Closed ChelseaSync handle",
			);
		}
	}

	/**
	 * @param {string} op Addon operation name.
	 * @param {...unknown} args Operation arguments (handle prepended).
	 * @returns {unknown} Native result.
	 * @throws {ChelseaError} INVALID_STATE when closed; wrapped native errors.
	 */
	_invoke(op, ...args) {
		this._ensureOpen();
		try {
			const addon = /** @type {Record<string, Function>} */ (
				/** @type {unknown} */ (this._addon)
			);
			const fn = addon[op];
			if (typeof fn !== "function") {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native addon has no operation ${op}`,
				);
			}
			return fn(this._handle, ...args);
		} catch (e) {
			throw wrapNativeError(e);
		}
	}

	/**
	 * Process exactly 960 mono Float32 samples at 48 kHz.
	 *
	 * @param {Float32Array} frame 960 finite mono samples.
	 * @returns {Float32Array} Converted output frame(s).
	 * @throws {ChelseaError} INVALID_ARGUMENT on bad frame; INVALID_STATE
	 *   after finish()/close() (call reset() first).
	 */
	process(frame) {
		assertFloat32Array(frame, FRAME_SAMPLES, "Audio frame");
		return /** @type {Float32Array} */ (this._invoke("process", frame));
	}

	/**
	 * Drain with 1.2 s of zero padding (including the synthetic tail).
	 * A second call returns an empty array; reset before reuse.
	 *
	 * @returns {Float32Array} Remaining buffered output.
	 * @throws {ChelseaError} INVALID_STATE when the handle is closed.
	 */
	finish() {
		return /** @type {Float32Array} */ (this._invoke("finish"));
	}

	/**
	 * Reset all streaming/filter state and clear the finished flag.
	 *
	 * @returns {void}
	 * @throws {ChelseaError} INVALID_STATE when the handle is closed.
	 */
	reset() {
		return /** @type {void} */ (this._invoke("reset"));
	}

	/**
	 * Reconfigure steps/past/future/pitch and stages; resets streaming
	 * state. Invalid options fail without mutating handle state.
	 *
	 * @param {object} [options] See normalizeConfigure for ranges.
	 * @returns {void}
	 * @throws {ChelseaError} INVALID_ARGUMENT on bad options.
	 */
	configure(options = {}) {
		return /** @type {void} */ (
			this._invoke("configure", ...normalizeConfigure(options))
		);
	}

	/**
	 * Enable adaptive pitch with a CREPE model path; null/'' disables.
	 *
	 * @param {string | null} [model] CREPE `.onnx` path, or null/'' to disable.
	 * @returns {void}
	 * @throws {ChelseaError} INVALID_STATE when the handle is closed.
	 */
	adaptive(model = null) {
		return /** @type {void} */ (
			this._invoke("adaptive", model ? String(model) : "")
		);
	}

	/**
	 * Direct target API: load `target` and clear the registry selection.
	 *
	 * @param {Float32Array} target Embedding (exact dim, finite).
	 * @returns {void}
	 * @throws {ChelseaError} INVALID_ARGUMENT on bad target.
	 */
	setTarget(target) {
		assertFloat32Array(target, this.embeddingDim, "Target embedding");
		return /** @type {void} */ (this._invoke("target", target));
	}

	/**
	 * Alias of setTarget(), kept from the original Node binding.
	 *
	 * @param {Float32Array} values Embedding (exact dim, finite).
	 * @returns {void}
	 * @throws {ChelseaError} INVALID_ARGUMENT on bad target.
	 */
	target(values) {
		return this.setTarget(values);
	}

	/**
	 * Idempotent. Releases the native handle exactly once.
	 *
	 * @returns {void}
	 */
	close() {
		if (this._closed) return;
		this._closed = true;
		const h = this._handle;
		this._handle = null;
		if (h) {
			try {
				this._addon.close(h);
			} catch {
				/* handle already gone */
			}
		}
	}
}

// --- Asynchronous API (worker thread, serialized per handle) -------------

/**
 * Asynchronous handle: native work runs on a dedicated worker thread.
 * Calls on one handle are serialized in issue order (FIFO); distinct
 * handles may run concurrently. Prefer this over `ChelseaSync` in
 * servers (the sync API blocks the event loop during inference).
 *
 * Lifecycle: `Chelsea.create()` → process/finish/reset → `close()`.
 * `close()` is idempotent and waits for queued calls to settle; calls
 * issued after close begins reject with ChelseaError INVALID_STATE.
 *
 * @example
 * ```js
 * const { Chelsea, syntheticEmbedding } = require('chelsea-core');
 * const v = await Chelsea.create('path/to/models', syntheticEmbedding());
 * try {
 *   const y = await v.process(new Float32Array(960));
 *   await v.reset();
 * } finally {
 *   await v.close(); // idempotent
 * }
 * ```
 */
class Chelsea {
	/**
	 * Internal: use `Chelsea.create()`.
	 *
	 * @param {string} addonPath Resolved addon path.
	 * @param {number} embeddingDim Dimension reported by the addon.
	 * @param {number} abiVersion Packed ABI version reported by the addon.
	 */
	constructor(addonPath, embeddingDim, abiVersion) {
		this.addonPath = addonPath;
		this.embeddingDim = embeddingDim;
		this.abiVersion = abiVersion;
		this._worker = new Worker(path.join(__dirname, "worker.cjs"), {
			workerData: { addon: addonPath },
		});
		this._pending = new Map();
		this._nextId = 0;
		this._tail = Promise.resolve();
		this._closed = false;
		this._closing = null;
		this._worker.on("message", ({ id, result, error }) => {
			const pending = this._pending.get(id);
			if (!pending) return;
			this._pending.delete(id);
			if (error)
				pending.reject(
					new ChelseaError(
						typeof error.code === "number"
							? error.code
							: ChelseaErrorCode.INTERNAL,
						error.message || "native call failed",
					),
				);
			else pending.resolve(result);
		});
		/**
		 * @param {unknown} e Worker error/exit reason.
		 * @returns {void}
		 */
		const fail = (e) => {
			this._closed = true;
			const err =
				e instanceof ChelseaError
					? e
					: new ChelseaError(
							ChelseaErrorCode.INTERNAL,
							`Worker failed: ${e instanceof Error ? e.message : e}`,
							{ cause: e },
						);
			for (const pending of this._pending.values()) pending.reject(err);
			this._pending.clear();
		};
		this._worker.on("error", fail);
		this._worker.on("exit", (code) => {
			if (!this._closed) fail(new Error(`Worker exited with code ${code}`));
		});
		const registry = registryMethods(this, (op, ...args) =>
			this._enqueue(op, args),
		);
		// Async contract: validation failures reject rather than throw sync.
		const registryRecord =
			/** @type {Record<string, (...args: Array<unknown>) => unknown>} */ (
				/** @type {unknown} */ (registry)
			);
		for (const name of Object.keys(registryRecord)) {
			const fn = /** @type {(...args: Array<unknown>) => unknown} */ (
				registryRecord[name]
			);
			registryRecord[name] = (...args) => {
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
	 *
	 * @param {string} models Path to the models directory.
	 * @param {Float32Array} target Direct target embedding (exact dim, finite).
	 * @param {{ addon?: string }} [options] Optional addon override.
	 * @returns {Promise<Chelsea>} Ready asynchronous handle.
	 * @throws {ChelseaError} INVALID_ARGUMENT on bad models/target;
	 *   INTERNAL when the addon/native create fails. Rejects (never throws sync).
	 * @example
	 * ```js
	 * const v = await Chelsea.create('path/to/models', syntheticEmbedding());
	 * ```
	 */
	static async create(models, target, options = {}) {
		assertModels(models);
		const addonPath = resolveAddonPath(options.addon);
		const addon = loadAddon(addonPath);
		const embeddingDim = dimFromAddon(addon);
		assertFloat32Array(target, embeddingDim, "Target embedding");
		const v = new Chelsea(addonPath, embeddingDim, abiFromAddon(addon));
		try {
			await v._dispatch("create", [path.resolve(models), target]);
		} catch (e) {
			v._closed = true;
			await v._worker.terminate().catch(() => {});
			throw wrapNativeError(e);
		}
		return v;
	}

	/** True once close() has begun; calls then reject INVALID_STATE. */
	get closed() {
		return this._closed;
	}

	/**
	 * @param {string} op Addon operation name.
	 * @param {Array<unknown>} args Operation arguments.
	 * @returns {Promise<unknown>} Native result routed by message id.
	 */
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

	/**
	 * Serialize: each call runs only after all previously issued calls on
	 * this handle have settled, in issue (FIFO) order.
	 *
	 * @param {string} op Addon operation name.
	 * @param {Array<unknown>} args Operation arguments.
	 * @returns {Promise<unknown>} Native result; rejects INVALID_STATE when closed.
	 */
	_enqueue(op, args) {
		if (this._closed) {
			return Promise.reject(
				new ChelseaError(ChelseaErrorCode.INVALID_STATE, "Closed engine"),
			);
		}
		const p = this._tail.then(() => this._dispatch(op, args));
		this._tail = p.then(
			() => undefined,
			() => undefined,
		);
		return p;
	}

	/**
	 * Process exactly 960 mono Float32 samples at 48 kHz.
	 *
	 * @param {Float32Array} frame 960 finite mono samples.
	 * @returns {Promise<Float32Array>} Converted output frame(s).
	 *   Rejects INVALID_ARGUMENT on bad frame (without queueing);
	 *   INVALID_STATE after finish()/close() (call reset() first).
	 */
	process(frame) {
		// Validate synchronously so bad frames reject without entering the queue.
		try {
			assertFloat32Array(frame, FRAME_SAMPLES, "Audio frame");
		} catch (e) {
			return Promise.reject(e);
		}
		return /** @type {Promise<Float32Array>} */ (
			this._enqueue("process", [frame])
		);
	}

	/**
	 * Drain with 1.2 s of zero padding (including the synthetic tail).
	 * A second call returns an empty array; reset before reuse.
	 *
	 * @returns {Promise<Float32Array>} Remaining buffered output.
	 */
	finish() {
		return /** @type {Promise<Float32Array>} */ (this._enqueue("finish", []));
	}

	/**
	 * Reset all streaming/filter state and clear the finished flag.
	 *
	 * @returns {Promise<void>}
	 */
	reset() {
		return /** @type {Promise<void>} */ (this._enqueue("reset", []));
	}

	/**
	 * Reconfigure steps/past/future/pitch and stages; resets streaming
	 * state. Invalid options reject without mutating handle state.
	 *
	 * @param {object} [options] See normalizeConfigure for ranges.
	 * @returns {Promise<void>}
	 */
	configure(options = {}) {
		let args;
		try {
			args = normalizeConfigure(options);
		} catch (e) {
			return Promise.reject(e);
		}
		return /** @type {Promise<void>} */ (this._enqueue("configure", args));
	}

	/**
	 * Enable adaptive pitch with a CREPE model path; null/'' disables.
	 *
	 * @param {string | null} [model] CREPE `.onnx` path, or null/'' to disable.
	 * @returns {Promise<void>}
	 */
	adaptive(model = null) {
		return /** @type {Promise<void>} */ (
			this._enqueue("adaptive", [model ? String(model) : ""])
		);
	}

	/**
	 * Direct target API: load `target` and clear the registry selection.
	 *
	 * @param {Float32Array} target Embedding (exact dim, finite).
	 * @returns {Promise<void>} Rejects INVALID_ARGUMENT on bad target.
	 */
	setTarget(target) {
		try {
			assertFloat32Array(target, this.embeddingDim, "Target embedding");
		} catch (e) {
			return Promise.reject(e);
		}
		return /** @type {Promise<void>} */ (this._enqueue("target", [target]));
	}

	/**
	 * Alias of setTarget(), kept from the original Node binding.
	 *
	 * @param {Float32Array} values Embedding (exact dim, finite).
	 * @returns {Promise<void>}
	 */
	target(values) {
		return this.setTarget(values);
	}

	/**
	 * Idempotent. Marks the handle closed immediately (new calls reject
	 * with INVALID_STATE), waits for already-queued calls to settle, then
	 * destroys the native handle and terminates the worker. Concurrent
	 * close() calls return the same promise.
	 *
	 * @returns {Promise<void>} Settles once queued work has drained and
	 *   the worker has terminated.
	 */
	close() {
		if (this._closing) return this._closing;
		this._closed = true;
		this._closing = (async () => {
			try {
				await this._tail;
				await this._dispatch("close", []).catch(() => {});
			} finally {
				await this._worker.terminate().catch(() => {});
			}
		})();
		return this._closing;
	}
}

/**
 * Factory equivalent to `Chelsea.create(...)`.
 *
 * @param {string} models Path to the models directory.
 * @param {Float32Array} target Direct target embedding (exact dim, finite).
 * @param {{ addon?: string }} [options] Optional addon override.
 * @returns {Promise<Chelsea>} Ready asynchronous handle.
 * @throws {ChelseaError} See Chelsea.create (rejects).
 * @example
 * ```js
 * const v = await createChelsea('path/to/models', syntheticEmbedding());
 * ```
 */
async function createChelsea(models, target, options) {
	return Chelsea.create(models, target, options);
}

/**
 * Factory equivalent to `new ChelseaSync(...)`.
 *
 * @param {string} models Path to the models directory.
 * @param {Float32Array} target Direct target embedding (exact dim, finite).
 * @param {{ addon?: string }} [options] Optional addon override.
 * @returns {ChelseaSync} Ready synchronous handle.
 * @throws {ChelseaError} See ChelseaSync constructor.
 * @example
 * ```js
 * const s = createChelseaSync('path/to/models', syntheticEmbedding());
 * ```
 */
function createChelseaSync(models, target, options) {
	return new ChelseaSync(models, target, options);
}

/**
 * Structural async-handle contract accepted by the stream/WAV factory
 * wrappers below (satisfied by every `Chelsea` instance).
 *
 * @typedef {object} ChelseaAsyncHandleLike
 * @property {(frame: Float32Array) => Promise<Float32Array>} process Process one 960-sample frame.
 * @property {() => Promise<Float32Array>} finish Drain the tail (`[]` if none).
 * @property {() => Promise<void>} reset Clear streaming state.
 */

// --- Web Streams / WAV adapters (lazy-required factories) ----------------
// lib/stream.cjs and lib/wav.cjs are loaded on first factory call rather
// than at module load: the core binding stays usable (and loadable for
// the model-free loading tests) even if a future adapter edit breaks,
// and there is no circular-require path back into this module. Both
// adapters sit on top of the asynchronous `Chelsea` handle only.

/**
 * Create a {@link https://developer.mozilla.org/en-US/docs/Web/API/TransformStream | TransformStream}
 * over an existing async handle: Float32Array chunks in, Float32Array
 * chunks out (both mono 48 kHz). See `lib/stream.cjs` for the buffering,
 * backpressure, final-partial-frame, and cancellation policies.
 *
 * @param {object} handle Ready handle from `Chelsea.create()`.
 * @param {{ onFrame?: (samples: Float32Array) => (void | Promise<void>), finalFramePolicy?: "pad"|"truncate"|"error", allowFinishTail?: boolean, maxBufferedSamples?: number, pullFrames?: number }} [options]
 *   Adapter options; see {@link createChelseaTransformStream} in
 *   `lib/stream.cjs` for the full contract.
 * @returns {TransformStream<Float32Array, Float32Array>} Stream pair.
 * @throws {ChelseaError} INVALID_ARGUMENT on a bad handle/options.
 * @example
 * ```js
 * const { readable, writable } = createChelseaTransformStream(v);
 * writable.getWriter().write(new Float32Array(960));
 * ```
 */
function createChelseaTransformStream(handle, options) {
	const { createChelseaTransformStream: factory } = require("./stream.cjs");
	return factory(
		/** @type {ChelseaAsyncHandleLike} */ (/** @type {unknown} */ (handle)),
		options,
	);
}

/**
 * Create the byte adapter: f32le mono 48 kHz bytes in, f32le mono
 * 48 kHz bytes out, on top of {@link createChelseaTransformStream}.
 * See `lib/stream.cjs` for alignment and backpressure semantics.
 *
 * @param {object} handle Ready handle from `Chelsea.create()`.
 * @param {{ onFrame?: (samples: Float32Array) => (void | Promise<void>), finalFramePolicy?: "pad"|"truncate"|"error", allowFinishTail?: boolean, maxBufferedSamples?: number, pullFrames?: number }} [options]
 *   Adapter options; see {@link createChelseaPcmTransformStream} in
 *   `lib/stream.cjs`.
 * @returns {TransformStream<Uint8Array, Uint8Array>} Byte stream pair.
 * @throws {ChelseaError} INVALID_ARGUMENT on a bad handle/options.
 * @example
 * ```js
 * const { readable, writable } = createChelseaPcmTransformStream(v);
 * // eslint-disable-next-line no-unused-vars
 * const w = writable.getWriter();
 * ```
 */
function createChelseaPcmTransformStream(handle, options) {
	const { createChelseaPcmTransformStream: factory } = require("./stream.cjs");
	return factory(
		/** @type {ChelseaAsyncHandleLike} */ (/** @type {unknown} */ (handle)),
		options,
	);
}

/**
 * Offline WAV-in → WAV-out conversion on an existing async handle.
 * Accepts `Buffer`/`Uint8Array` input (e.g. from
 * `node:fs/promises.readFile`) and returns WAV bytes; see
 * `lib/wav.cjs` for the supported-format contract and
 * {@link convertWavBytes} for the timings shape. No real-time pacing:
 * frames are issued as fast as the worker drains them.
 *
 * @param {object} handle Ready handle from `Chelsea.create()`.
 * @param {Buffer | Uint8Array} inputBytes Complete WAV file bytes.
 * @param {{ outputSampleRate?: number, outputFormat?: "pcm16"|"float32", dropFinishTail?: boolean, allowBitDepthAny?: boolean, onFrame?: (samples: Float32Array) => (void | Promise<void>) }} [options]
 *   Conversion options; see `lib/wav.cjs`.
 * @returns {Promise<{ wav: Buffer, timings: object, stats: object }>}
 *   Encoded WAV plus `initMs`/`decodeMs`/`convertMs`/`encodeMs`/`ioMs`
 *   timings and frame/sample statistics.
 * @throws {ChelseaError} INVALID_ARGUMENT on unsupported input/options;
 *   INVALID_STATE/INTERNAL from the engine. Rejects (never throws sync).
 * @example
 * ```js
 * const fs = require('node:fs/promises');
 * const { wav, timings } = await convertWav(v, await fs.readFile('in.wav'));
 * ```
 */
function convertWav(handle, inputBytes, options) {
	const { convertWav: conv } = require("./wav.cjs");
	return conv(
		/** @type {ChelseaAsyncHandleLike} */ (/** @type {unknown} */ (handle)),
		inputBytes,
		options,
	);
}

/**
 * Decode WAV bytes to mono 48 kHz float samples. Supported input:
 * integer PCM 8/16/24/32-bit and IEEE float 32/64-bit (optionally
 * WAVE_FORMAT_EXTENSIBLE); 1 or 2 channels (stereo averaged); any
 * rate 8000…192000 Hz (48000 passes through, others linear-resampled).
 * See `lib/wav.cjs` for the full contract.
 *
 * @param {Buffer | Uint8Array} input Complete WAV file bytes.
 * @returns {{ samples: Float32Array, channels: number, sampleRate: number, format: "pcm" | "float", bitsPerSample: number, inputFrames: number }} Decoded mono samples plus metadata.
 * @throws {ChelseaError} INVALID_ARGUMENT on unsupported/malformed input.
 * @example
 * ```js
 * const { samples } = decodeWav(await fs.readFile('in.wav'));
 * ```
 */
function decodeWav(input) {
	const { decodeWav: dec } = require("./wav.cjs");
	return dec(input);
}

/**
 * Encode mono samples as a canonical 48 kHz WAV file.
 *
 * @param {Float32Array} samples Finite mono samples (any length, incl. 0).
 * @param {{ format?: "pcm16" | "float32" }} [options] Output format (default `"pcm16"`).
 * @returns {Buffer} Complete WAV file bytes.
 * @throws {ChelseaError} INVALID_ARGUMENT on bad samples/format.
 * @example
 * ```js
 * await fs.writeFile('out.wav', encodeWav(samples));
 * ```
 */
function encodeWav(samples, options) {
	const { encodeWav: enc } = require("./wav.cjs");
	return enc(samples, options);
}

// --- Optional embedding catalog (phase 7; lazy-required like above) ----
// See lib/embeddings.cjs and docs/embeddings.md. No voice assets are
// bundled: catalogs reference user-supplied files only, and every
// entry must declare engine "meanvc2" (Beatrice/Flamingo weights are
// a different embedding space and are rejected).

/**
 * Parse + validate an embedding catalog manifest without registering
 * anything. See `lib/embeddings.cjs` for the schema.
 *
 * @param {string | Buffer | object} input Manifest JSON text/bytes or parsed object.
 * @param {string} [baseDir] Directory entry files are relative to.
 * @param {{ expectedDim?: number }} [options] Expected embedding dimension.
 * @returns {{ schemaVersion: number, baseDir: string, entries: Array<object> }} Validated catalog.
 * @throws {ChelseaError} INVALID_ARGUMENT on any schema violation.
 */
function parseEmbeddingCatalog(input, baseDir, options) {
	const { parseEmbeddingCatalog: parse } = require("./embeddings.cjs");
	return parse(input, baseDir, options);
}

/**
 * Load + validate one embedding file (`.f32` raw f32le or restricted
 * `.npy`) in pure JavaScript. The native handles re-validate from
 * disk in `registerEmbeddingFile`.
 *
 * @param {string} file Path to the embedding file.
 * @param {{ expectedDim?: number }} [options] Expected dimension (default 256).
 * @returns {{ values: Float32Array, dim: number, bytes: number, sha256: string }} Loaded embedding + file facts.
 * @throws {ChelseaError} INVALID_ARGUMENT on any problem.
 */
function loadEmbeddingFile(file, options) {
	const { loadEmbeddingFile: load } = require("./embeddings.cjs");
	return load(file, options);
}

/**
 * Inspect one embedding file (fully parsed + finite-checked) without
 * returning its values.
 *
 * @param {string} file Path to the embedding file.
 * @param {{ expectedDim?: number }} [options] Expected dimension (default 256).
 * @returns {{ dim: number, bytes: number, sha256: string }} File facts.
 * @throws {ChelseaError} INVALID_ARGUMENT on any problem.
 */
function inspectEmbeddingFile(file, options) {
	const { inspectEmbeddingFile: inspect } = require("./embeddings.cjs");
	return inspect(file, options);
}

/**
 * Load a JSON embedding catalog and register every entry on `handle`
 * (sync or async Chelsea handle, or a duck-typed equivalent exposing
 * `registerEmbeddingFile`/`registerEmbedding`). All files and hashes
 * are validated before the first registration. See
 * `lib/embeddings.cjs` for the full contract.
 *
 * @param {object} handle Ready Chelsea handle.
 * @param {string} catalogPath Path to the catalog JSON manifest.
 * @param {{ overwrite?: boolean, requireSha256?: boolean, expectedDim?: number }} [options] Registration options.
 * @returns {Promise<{ ids: string[], entries: Array<object> }>} Registered ids + per-entry file facts (no values).
 * @throws {ChelseaError} INVALID_ARGUMENT on catalog/file violations.
 */
function loadEmbeddingCatalog(handle, catalogPath, options) {
	const { loadEmbeddingCatalog: load } = require("./embeddings.cjs");
	return load(
		/** @type {object} */ (/** @type {unknown} */ (handle)),
		catalogPath,
		options,
	);
}

module.exports = {
	Chelsea,
	ChelseaSync,
	ChelseaError,
	ChelseaErrorCode,
	FRAME_SAMPLES,
	createChelsea,
	createChelseaSync,
	createChelseaTransformStream,
	createChelseaPcmTransformStream,
	convertWav,
	decodeWav,
	encodeWav,
	parseEmbeddingCatalog,
	loadEmbeddingFile,
	inspectEmbeddingFile,
	loadEmbeddingCatalog,
	resolveAddonPath,
	getEmbeddingDim,
	getAbiVersion,
	syntheticEmbedding,
};
