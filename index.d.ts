/**
 * chelsea-core — TypeScript declarations.
 *
 * Thin wrapper over the stable `chelsea_audio_*` C ABI (48 kHz mono
 * pipeline) via the `chelsea_node.node` N-API addon. The native library
 * does all DSP/ONNX work; this package adds loading, validation, and
 * (for `Chelsea`) worker-thread serialization only.
 *
 * NOTE: there is currently no published / licensed release. Do not
 * publish until the dependency and license audit in ROADMAP.md passes.
 */

/** Numeric codes mirroring `CHELSEA_ERR_*` in chelsea.h. */
export enum ChelseaErrorCode {
	OK = 0,
	INVALID_ARGUMENT = -1,
	INVALID_STATE = -2,
	NOT_FOUND = -3,
	ALREADY_EXISTS = -4,
	INTERNAL = -5,
}

/**
 * Error thrown/rejected by all chelsea-core calls.
 *
 * `code` is the numeric C ABI code; `errorName` is its short label.
 * JavaScript-side validation (wrong frame size, non-finite samples, bad
 * options, closed handle, missing addon) uses the same numeric codes.
 *
 * @example
 * ```ts
 * try {
 *	 await v.process(frame);
 * } catch (e) {
 *	 if (e instanceof ChelseaError) console.error(e.code, e.errorName, e.message);
 * }
 * ```
 */
export class ChelseaError extends Error {
	/** Numeric `CHELSEA_ERR_*` code. */
	readonly code: number;
	/** Short human-readable label for `code`. */
	readonly errorName: string;
	/** Optional underlying cause (native error / worker failure). */
	readonly cause?: unknown;
	/**
	 * @param code Numeric `CHELSEA_ERR_*` code.
	 * @param message Native/validation detail appended to the label.
	 * @param options Optional underlying cause.
	 */
	constructor(code: number, message: string, options?: { cause?: unknown });
}

/** Samples per `process()` frame: exactly 960 mono samples at 48 kHz. */
export const FRAME_SAMPLES: 960;

export interface ChelseaOptions {
	/**
	 * Explicit path to `chelsea_node.node`. Overrides $CHELSEA_ADDON and
	 * the default search order (prebuilds/, build/Release/, package root).
	 * When given, the path MUST exist or resolution throws ChelseaError.
	 */
	addon?: string;
}

export interface ConfigureOptions {
	/** ODE steps, integer 1..8. Default 2. */
	steps?: number;
	/** Past frames, integer 0..30. Default 8. */
	past?: number;
	/** Future frames, integer 0..30. Default 4. */
	future?: number;
	/** Pitch shift in semitones, finite, |pitch| <= 12. Default 0. */
	pitch?: number;
	/** Pre-processing (noise reduction/gate). Default true. */
	pre?: boolean;
	/** Post-processing. Default true. */
	post?: boolean;
	/** Voice-conversion block enabled. Default true. */
	vc?: boolean;
	/** Finite pre-strength. Default 1. */
	preStrength?: number;
	/** Finite post-strength. Default 1. */
	postStrength?: number;
}

/** Methods shared by the asynchronous and synchronous handles. */
export interface ChelseaHandle {
	/** Resolved path of the loaded `chelsea_node.node` addon. */
	readonly addonPath: string;
	/** Expected speaker-embedding dimension (256 for the current models). */
	readonly embeddingDim: number;
	/** Packed native ABI version: (major << 16) | (minor << 8) | patch. */
	readonly abiVersion: number;
	/** True once close() has begun; calls then fail with INVALID_STATE. */
	readonly closed: boolean;

	/**
	 * Process exactly 960 mono Float32 samples at 48 kHz.
	 *
	 * @param frame 960 finite mono samples.
	 * @returns Converted output frame(s).
	 * @throws ChelseaError INVALID_ARGUMENT on a bad frame; INVALID_STATE
	 *   after finish()/close() (call reset() first).
	 */
	process(frame: Float32Array): Promise<Float32Array> | Float32Array;
	/**
	 * Drain with 1.2 s of zero padding (including the synthetic tail).
	 * A second call returns an empty array. Reset before reuse.
	 *
	 * @returns Remaining buffered output.
	 */
	finish(): Promise<Float32Array> | Float32Array;
	/**
	 * Reset all streaming/filter state and clear the finished flag.
	 *
	 * @returns Nothing.
	 */
	reset(): Promise<void> | void;
	/**
	 * Reconfigure steps/past/future/pitch and stages; resets streaming
	 * state. Invalid options fail without mutating handle state.
	 *
	 * @param options See ConfigureOptions for ranges/defaults.
	 * @returns Nothing.
	 * @throws ChelseaError INVALID_ARGUMENT on bad options.
	 */
	configure(options?: ConfigureOptions): Promise<void> | void;
	/**
	 * Enable adaptive pitch with a CREPE model path, or disable with null/''.
	 *
	 * @param model CREPE `.onnx` path, or null/'' to disable.
	 * @returns Nothing.
	 */
	adaptive(model?: string | null): Promise<void> | void;
	/**
	 * Direct embedding API: load `target` (embeddingDim finite floats)
	 * into the engine and reset; clears any registry selection.
	 *
	 * @param target Embedding (exact dim, finite).
	 * @returns Nothing.
	 * @throws ChelseaError INVALID_ARGUMENT on bad target.
	 */
	setTarget(target: Float32Array): Promise<void> | void;
	/**
	 * Alias of setTarget(), kept from the original Node binding.
	 *
	 * @param values Embedding (exact dim, finite).
	 * @returns Nothing.
	 */
	target(values: Float32Array): Promise<void> | void;

	// -- Embedding registry (mirrors chelsea_audio_embedding_*) -------------
	/**
	 * Copy an embedding into the registry (finite + exact dim required).
	 *
	 * @param name Non-empty registry name.
	 * @param values Embedding (exact dim, finite).
	 * @param overwrite Replace an existing entry when true.
	 * @returns Nothing.
	 * @throws ChelseaError on duplicate name (unless overwrite), bad dim,
	 *   or non-finite values.
	 */
	registerEmbedding(
		name: string,
		values: Float32Array,
		overwrite?: boolean,
	): Promise<void> | void;
	/**
	 * @param name Registry name to look up.
	 * @returns True when an embedding with that name is registered.
	 */
	embeddingExists(name: string): Promise<boolean> | boolean;
	/**
	 * @returns Number of embeddings currently in the registry.
	 */
	embeddingCount(): Promise<number> | number;
	/**
	 * @returns Registered names, sorted.
	 */
	embeddingList(): Promise<string[]> | string[];
	/**
	 * @param name Registry name to copy out.
	 * @returns Copy of the registered embedding.
	 * @throws ChelseaError NOT_FOUND for unknown names.
	 */
	getEmbedding(name: string): Promise<Float32Array> | Float32Array;
	/**
	 * @returns Currently selected registry name ('' when a direct target is loaded).
	 */
	selectedEmbedding(): Promise<string> | string;
	/**
	 * @param name Registry name to remove.
	 * @returns Nothing.
	 * @throws ChelseaError NOT_FOUND for unknown names; rejected for the
	 *   selected embedding until another is loaded.
	 */
	removeEmbedding(name: string): Promise<void> | void;
	/**
	 * Copy a registered embedding into the engine and reset.
	 *
	 * @param name Registry name to select.
	 * @returns Nothing.
	 * @throws ChelseaError NOT_FOUND for unknown names.
	 */
	selectEmbedding(name: string): Promise<void> | void;

	/**
	 * Idempotent. Releases the native handle exactly once.
	 *
	 * @returns Nothing (sync) or a promise settling once queued async
	 *   work has drained (async).
	 */
	close(): Promise<void> | void;
}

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
 * ```ts
 * const v = await Chelsea.create('path/to/models', syntheticEmbedding());
 * try {
 *	 const y = await v.process(new Float32Array(960));
 *	 await v.reset();
 * } finally {
 *	 await v.close(); // idempotent
 * }
 * ```
 */
export class Chelsea implements ChelseaHandle {
	/**
	 * Create a handle. Loads the addon on this thread first (fast failure
	 * on a missing binary, and to learn the embedding dimension), then
	 * creates the native handle inside the worker.
	 *
	 * @param models Path to the models directory.
	 * @param target Direct target embedding (exact dim, finite).
	 * @param options Optional addon override.
	 * @returns Ready asynchronous handle.
	 * @throws ChelseaError INVALID_ARGUMENT on bad models/target; INTERNAL
	 *   when the addon/native create fails. Rejects (never throws sync).
	 */
	static create(
		models: string,
		target: Float32Array,
		options?: ChelseaOptions,
	): Promise<Chelsea>;

	readonly addonPath: string;
	readonly embeddingDim: number;
	readonly abiVersion: number;
	readonly closed: boolean;

	/**
	 * @param frame 960 finite mono samples.
	 * @returns Converted output frame(s); rejects without queueing on a bad frame.
	 */
	process(frame: Float32Array): Promise<Float32Array>;
	/** @returns Remaining buffered output after the 1.2 s drain padding. */
	finish(): Promise<Float32Array>;
	/** @returns Nothing. */
	reset(): Promise<void>;
	/**
	 * @param options See ConfigureOptions for ranges/defaults.
	 * @returns Nothing; rejects INVALID_ARGUMENT without mutating state.
	 */
	configure(options?: ConfigureOptions): Promise<void>;
	/**
	 * @param model CREPE `.onnx` path, or null/'' to disable.
	 * @returns Nothing.
	 */
	adaptive(model?: string | null): Promise<void>;
	/**
	 * @param target Embedding (exact dim, finite).
	 * @returns Nothing; rejects INVALID_ARGUMENT on bad target.
	 */
	setTarget(target: Float32Array): Promise<void>;
	/**
	 * @param values Embedding (exact dim, finite).
	 * @returns Nothing.
	 */
	target(values: Float32Array): Promise<void>;

	/**
	 * @param name Non-empty registry name.
	 * @param values Embedding (exact dim, finite).
	 * @param overwrite Replace an existing entry when true.
	 * @returns Nothing.
	 */
	registerEmbedding(
		name: string,
		values: Float32Array,
		overwrite?: boolean,
	): Promise<void>;
	/**
	 * @param name Registry name to look up.
	 * @returns True when registered.
	 */
	embeddingExists(name: string): Promise<boolean>;
	/** @returns Number of registered embeddings. */
	embeddingCount(): Promise<number>;
	/** @returns Registered names, sorted. */
	embeddingList(): Promise<string[]>;
	/**
	 * @param name Registry name to copy out.
	 * @returns Copy of the registered embedding; rejects NOT_FOUND if unknown.
	 */
	getEmbedding(name: string): Promise<Float32Array>;
	/** @returns Selected registry name ('' for direct target). */
	selectedEmbedding(): Promise<string>;
	/**
	 * @param name Registry name to remove.
	 * @returns Nothing; rejects for unknown/selected names.
	 */
	removeEmbedding(name: string): Promise<void>;
	/**
	 * @param name Registry name to select.
	 * @returns Nothing; rejects NOT_FOUND if unknown.
	 */
	selectEmbedding(name: string): Promise<void>;

	/**
	 * Idempotent. Waits for queued calls to settle, then destroys the
	 * native handle and terminates the worker.
	 *
	 * @returns Promise settling once the handle is fully closed.
	 */
	close(): Promise<void>;
}

/**
 * Synchronous handle: calls the addon directly on the calling thread.
 * Simpler and deterministic, but blocks the event loop for the duration
 * of each inference call. One handle must be used from one thread at a
 * time. `close()` is idempotent.
 *
 * @example
 * ```ts
 * const s = new ChelseaSync('path/to/models', syntheticEmbedding());
 * try {
 *	 const y = s.process(new Float32Array(960));
 * } finally {
 *	 s.close();
 * }
 * ```
 */
export class ChelseaSync implements ChelseaHandle {
	/**
	 * @param models Path to the models directory.
	 * @param target Direct target embedding (exact dim, finite).
	 * @param options Optional addon override.
	 * @throws ChelseaError INVALID_ARGUMENT on bad models/target; INTERNAL
	 *   when the addon cannot be found/loaded or native create fails.
	 */
	constructor(models: string, target: Float32Array, options?: ChelseaOptions);

	readonly addonPath: string;
	readonly embeddingDim: number;
	readonly abiVersion: number;
	readonly closed: boolean;

	/**
	 * @param frame 960 finite mono samples.
	 * @returns Converted output frame(s).
	 * @throws ChelseaError INVALID_ARGUMENT on a bad frame.
	 */
	process(frame: Float32Array): Float32Array;
	/** @returns Remaining buffered output after the 1.2 s drain padding. */
	finish(): Float32Array;
	/** @returns Nothing. */
	reset(): void;
	/**
	 * @param options See ConfigureOptions for ranges/defaults.
	 * @returns Nothing.
	 * @throws ChelseaError INVALID_ARGUMENT on bad options.
	 */
	configure(options?: ConfigureOptions): void;
	/**
	 * @param model CREPE `.onnx` path, or null/'' to disable.
	 * @returns Nothing.
	 */
	adaptive(model?: string | null): void;
	/**
	 * @param target Embedding (exact dim, finite).
	 * @returns Nothing.
	 * @throws ChelseaError INVALID_ARGUMENT on bad target.
	 */
	setTarget(target: Float32Array): void;
	/**
	 * @param values Embedding (exact dim, finite).
	 * @returns Nothing.
	 */
	target(values: Float32Array): void;

	/**
	 * @param name Non-empty registry name.
	 * @param values Embedding (exact dim, finite).
	 * @param overwrite Replace an existing entry when true.
	 * @returns Nothing.
	 */
	registerEmbedding(
		name: string,
		values: Float32Array,
		overwrite?: boolean,
	): void;
	/**
	 * @param name Registry name to look up.
	 * @returns True when registered.
	 */
	embeddingExists(name: string): boolean;
	/** @returns Number of registered embeddings. */
	embeddingCount(): number;
	/** @returns Registered names, sorted. */
	embeddingList(): string[];
	/**
	 * @param name Registry name to copy out.
	 * @returns Copy of the registered embedding.
	 * @throws ChelseaError NOT_FOUND for unknown names.
	 */
	getEmbedding(name: string): Float32Array;
	/** @returns Selected registry name ('' for direct target). */
	selectedEmbedding(): string;
	/**
	 * @param name Registry name to remove.
	 * @returns Nothing.
	 * @throws ChelseaError for unknown/selected names.
	 */
	removeEmbedding(name: string): void;
	/**
	 * @param name Registry name to select.
	 * @returns Nothing.
	 * @throws ChelseaError NOT_FOUND for unknown names.
	 */
	selectEmbedding(name: string): void;

	/**
	 * Idempotent. Releases the native handle exactly once.
	 *
	 * @returns Nothing.
	 */
	close(): void;
}

/**
 * Factory equivalent to `Chelsea.create(...)`.
 *
 * @param models Path to the models directory.
 * @param target Direct target embedding (exact dim, finite).
 * @param options Optional addon override.
 * @returns Ready asynchronous handle.
 */
export function createChelsea(
	models: string,
	target: Float32Array,
	options?: ChelseaOptions,
): Promise<Chelsea>;

/**
 * Factory equivalent to `new ChelseaSync(...)`.
 *
 * @param models Path to the models directory.
 * @param target Direct target embedding (exact dim, finite).
 * @param options Optional addon override.
 * @returns Ready synchronous handle.
 * @throws ChelseaError See ChelseaSync constructor.
 */
export function createChelseaSync(
	models: string,
	target: Float32Array,
	options?: ChelseaOptions,
): ChelseaSync;

/**
 * Resolve the `chelsea_node.node` path or throw ChelseaError.
 *
 * @param override Explicit path or options object; must exist when given.
 * @returns Absolute path of an existing addon binary.
 * @throws ChelseaError INTERNAL when no candidate exists.
 */
export function resolveAddonPath(override?: string | ChelseaOptions): string;

/**
 * Speaker-embedding dimension reported by the loaded addon.
 *
 * @param addonOverride Optional explicit addon path / options.
 * @returns Embedding dimension (256 for the current models).
 * @throws ChelseaError When no addon can be found or loaded.
 */
export function getEmbeddingDim(
	addonOverride?: string | ChelseaOptions,
): number;

/**
 * Packed ABI version ((major<<16)|(minor<<8)|patch) reported by the addon.
 *
 * @param addonOverride Optional explicit addon path / options.
 * @returns Packed ABI version (e.g. `0x00010000` for 1.0.0).
 * @throws ChelseaError When no addon can be found or loaded.
 */
export function getAbiVersion(addonOverride?: string | ChelseaOptions): number;

/**
 * Deterministic synthetic embedding (dim 0 = 1, rest 0); tests only.
 *
 * @param dim Embedding dimension to allocate (default 256).
 * @returns Finite synthetic embedding of length `dim`.
 */
export function syntheticEmbedding(dim?: number): Float32Array;
