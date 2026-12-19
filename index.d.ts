/**
 * chelsea-core — TypeScript declarations.
 *
 * Thin wrapper over the stable `chelsea_audio_*` C ABI (48 kHz mono
 * pipeline) via the `chelsea_node.node` N-API addon. The native library
 * does all DSP/ONNX work; this package adds loading, validation, and
 * (for `Chelsea`) worker-thread serialization only.
 *
 * NOTE: universal-package distribution. The npm tarball carries no
 * ONNX weights and no native binaries (only models/catalog.json and
 * native/catalog.json pins plus license texts). Models download on
 * first use from the GitHub release `models-v1` and the host native
 * prebuild from `native-v1`, both into the per-user cache (SHA-256
 * verified, offline reuse). Chelsea's own code is MIT
 * (Copyright (c) 2026 fox3000foxy, see LICENSE); model weights keep
 * their own licenses (models/LICENSES.md).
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

/** Progress event emitted while first-use models download. */
export interface ModelDownloadProgressInfo {
	/** Bare file name being downloaded (e.g. `"asr.onnx"`). */
	file: string;
	/** Bytes written so far. */
	downloadedBytes: number;
	/** Expected total bytes (catalog pin). */
	totalBytes: number;
	/** Completion 0..100. */
	percent: number;
	/** Smoothed throughput estimate (bytes/second). */
	bytesPerSecond: number;
	/** True on the final event for this file. */
	done: boolean;
}

export interface ChelseaOptions {
	/**
	 * Explicit path to `chelsea_node.node`. Overrides $CHELSEA_ADDON and
	 * the default search order (prebuilds/, build/Release/, package root).
	 * When given, the path MUST exist or resolution throws ChelseaError.
	 */
	addon?: string;
	/**
	 * Explicit models directory (custom override). Overrides
	 * $CHELSEA_MODELS and the managed cache/bundled resolution. When
	 * given, the directory MUST exist or resolution throws ChelseaError,
	 * and it is used exactly as given (no download, no hash checks).
	 * Omit to use the staged `models/` tree when present, else the
	 * verified cache (downloading on first use).
	 */
	models?: string;
	/**
	 * Cache root for downloaded models (default `$CHELSEA_CACHE_DIR`,
	 * else `$XDG_CACHE_HOME/chelsea-core`, else
	 * `~/.cache/chelsea-core`). The pinned files live in its
	 * `models-v1/` subdirectory. Ignored with an explicit `models`.
	 */
	cacheDir?: string;
	/**
	 * Download base URL override (default: catalog `download.baseUrl`,
	 * the GitHub release `models-v1`; `$CHELSEA_MODELS_BASE_URL` also
	 * honoured). Per-file URLs are `<baseUrl>/<file>`.
	 */
	modelBaseUrl?: string;
	/**
	 * Allow first-use model downloads (default true;
	 * `$CHELSEA_DOWNLOAD_MODELS=0` disables). When false and no usable
	 * models exist, creation/resolution fails with an actionable
	 * ChelseaError. Explicit overrides are unaffected.
	 */
	downloadModels?: boolean;
	/**
	 * Suppress terminal download progress (default false;
	 * `$CHELSEA_MODELS_SILENT=1` forces silent). Progress is also
	 * auto-suppressed when stderr is not a TTY; `onProgress` callbacks
	 * fire regardless.
	 */
	silent?: boolean;
	/** Progress callback for every chunk and completed file. */
	onProgress?: (info: ModelDownloadProgressInfo) => void;
	/** Socket-inactivity timeout per download request, ms (default 120000). */
	downloadTimeoutMs?: number;
	/** Cross-process download-lock wait cap, ms (default 900000). */
	lockTimeoutMs?: number;
	/**
	 * Native prebuild archive base URL override (default: shipped
	 * `native/catalog.json` `download.baseUrl`, the GitHub release
	 * `native-v1`; `$CHELSEA_NATIVE_BASE_URL` also honoured). Ignored
	 * with an explicit `addon`.
	 */
	nativeBaseUrl?: string;
	/**
	 * Native release tag / cache subdirectory override (default
	 * `native-v1` from the shipped catalog).
	 */
	nativeTag?: string;
	/**
	 * Native catalog override for tests: a path to a catalog JSON
	 * file or a pre-parsed catalog object. Defaults to the packaged
	 * `native/catalog.json`.
	 */
	nativeCatalog?: string | object;
	/**
	 * Allow first-use native prebuild downloads (default true;
	 * `$CHELSEA_DOWNLOAD_NATIVE=0` disables). When false and no
	 * usable cached/staged prebuild exists, creation fails with an
	 * actionable ChelseaError. Explicit overrides are unaffected.
	 */
	downloadNative?: boolean;
	/**
	 * Host platform overrides used only for native prebuild
	 * selection (testing unsupported hosts). Omit on real hosts.
	 */
	nativePlatform?: string;
	/** Host arch override for native prebuild selection (testing). */
	nativeArch?: string;
	/** Host libc override for native prebuild selection (testing). */
	nativeLibc?: string;
}

/** Options-object form of Chelsea.create()/new ChelseaSync(). */
export interface ChelseaCreateOptions extends ChelseaOptions {
	/** Direct target embedding (exact dim, finite). */
	target: Float32Array;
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
	/** Resolved models directory (bundled default or explicit override). */
	readonly modelsPath: string;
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
	 * Load an embedding file (.f32 raw f32le or restricted .npy) from
	 * disk and register it under `name`. The native core validates
	 * dimension, finiteness, and the optional sha256 pin (see
	 * docs/embeddings.md; the seven built-ins are separate).
	 *
	 * @param name Catalog-style id ([a-z0-9][a-z0-9._-]{0,63}).
	 * @param file Path to a `.f32` or `.npy` embedding file.
	 * @param options Optional sha256 pin and overwrite flag.
	 * @returns Nothing.
	 * @throws ChelseaError on bad file/dim/sha or duplicate name.
	 */
	registerEmbeddingFile(
		name: string,
		file: string,
		options?: RegisterEmbeddingFileOptions,
	): Promise<void> | void;
	/**
	 * Register a built-in embedding under its own id (phase 9; seven
	 * allowlisted ids — see listBuiltinEmbeddings). The native core
	 * validates the embedded copy (dimension/finiteness/SHA-256 pin).
	 *
	 * @param id Built-in embedding id.
	 * @param options Optional overwrite flag.
	 * @returns Nothing.
	 * @throws ChelseaError NOT_FOUND for unknown ids; ALREADY_EXISTS
	 *   for duplicates (unless overwrite).
	 */
	registerBuiltinEmbedding(
		id: string,
		options?: RegisterBuiltinEmbeddingOptions,
	): Promise<void> | void;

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
	/** Bundled-models form: models resolve from $CHELSEA_MODELS or the bundled `models/` directory. */
	static create(
		models: null | undefined,
		target: Float32Array,
		options?: ChelseaOptions,
	): Promise<Chelsea>;
	/** Bundled-models shorthand: `Chelsea.create(target)`. */
	static create(
		target: Float32Array,
		options?: ChelseaOptions,
	): Promise<Chelsea>;
	/** Options-object form: `Chelsea.create({ target, models?, addon? })`. */
	static create(options: ChelseaCreateOptions): Promise<Chelsea>;

	readonly addonPath: string;
	readonly modelsPath: string;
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
	 * @param name Catalog-style id.
	 * @param file Path to a `.f32`/`.npy` embedding file.
	 * @param options Optional sha256 pin / overwrite.
	 * @returns Nothing; rejects on bad file/sha or duplicate name.
	 */
	registerEmbeddingFile(
		name: string,
		file: string,
		options?: RegisterEmbeddingFileOptions,
	): Promise<void>;
	/**
	 * @param id Built-in embedding id (see listBuiltinEmbeddings).
	 * @param options Optional overwrite flag.
	 * @returns Nothing; rejects NOT_FOUND for unknown ids.
	 */
	registerBuiltinEmbedding(
		id: string,
		options?: RegisterBuiltinEmbeddingOptions,
	): Promise<void>;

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
	/** Bundled-models form: models resolve from $CHELSEA_MODELS or the bundled `models/` directory. */
	constructor(
		models: null | undefined,
		target: Float32Array,
		options?: ChelseaOptions,
	);
	/** Bundled-models shorthand: `new ChelseaSync(target)`. */
	constructor(target: Float32Array, options?: ChelseaOptions);
	/** Options-object form: `new ChelseaSync({ target, models?, addon? })`. */
	constructor(options: ChelseaCreateOptions);

	readonly addonPath: string;
	readonly modelsPath: string;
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
	 * @param name Catalog-style id.
	 * @param file Path to a `.f32`/`.npy` embedding file.
	 * @param options Optional sha256 pin / overwrite.
	 * @returns Nothing.
	 * @throws ChelseaError on bad file/sha or duplicate name.
	 */
	registerEmbeddingFile(
		name: string,
		file: string,
		options?: RegisterEmbeddingFileOptions,
	): void;
	/**
	 * @param id Built-in embedding id (see listBuiltinEmbeddings).
	 * @param options Optional overwrite flag.
	 * @returns Nothing.
	 * @throws ChelseaError NOT_FOUND for unknown ids.
	 */
	registerBuiltinEmbedding(
		id: string,
		options?: RegisterBuiltinEmbeddingOptions,
	): void;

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
export function createChelsea(
	models: null | undefined,
	target: Float32Array,
	options?: ChelseaOptions,
): Promise<Chelsea>;
export function createChelsea(
	target: Float32Array,
	options?: ChelseaOptions,
): Promise<Chelsea>;
export function createChelsea(options: ChelseaCreateOptions): Promise<Chelsea>;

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
export function createChelseaSync(
	models: null | undefined,
	target: Float32Array,
	options?: ChelseaOptions,
): ChelseaSync;
export function createChelseaSync(
	target: Float32Array,
	options?: ChelseaOptions,
): ChelseaSync;
export function createChelseaSync(options: ChelseaCreateOptions): ChelseaSync;

/** One pinned file inside a native platform slot. */
export interface NativeFilePin {
	file: string;
	bytes: number;
	sha256: string;
}

/** One pinned platform archive from `native/catalog.json`. */
export interface NativePlatformPin {
	tag: string;
	os: string;
	cpu: string;
	libc: string | null;
	asset: string;
	bytes: number;
	sha256: string;
	files: NativeFilePin[];
}

/** Detected native platform tag plus its catalog pin facts. */
export interface NativePlatformInfo {
	/** Platform tag, for example `"linux-x64-glibc"`. */
	tag: string;
	/** Node `process.platform` value. */
	platform: string;
	/** Node `process.arch` value. */
	arch: string;
	/** Detected libc (`"glibc"`/`"musl"` on Linux, else null). */
	libc: string | null;
}

/**
 * Detect the supported native platform tag for this host (with the
 * testing overrides from ChelseaOptions) or throw ChelseaError
 * naming the supported tags. Never touches the network.
 */
export function detectNativeTag(
	options?: ChelseaOptions,
): NativePlatformInfo & { pin: NativePlatformPin };

/**
 * Cached native slot directory for a detected platform tag
 * (`<cacheRoot>/native-v1/<tag>`; pure path math, creates nothing).
 */
export function getCachedNativeDir(
	options: ChelseaOptions | undefined,
	platformTag: string,
): string;

/**
 * Ensure the pinned native prebuild for this host is present and
 * verified in the cache slot, downloading and safely extracting the
 * pinned archive on first use (asynchronous, in-process). A
 * complete verified cache resolves with zero network access.
 *
 * @param options Download/cache options.
 * @returns Absolute cached slot directory (contains chelsea_node.node).
 * @throws ChelseaError when the platform is unsupported, downloading
 *   is disabled, or any download/verification fails.
 */
export function ensureNativeDownloaded(
	options?: ChelseaOptions,
): Promise<string>;

/**
 * Synchronous form of {@link ensureNativeDownloaded} (cold caches are
 * filled by a bounded child-process downloader).
 */
export function ensureNativeDownloadedSync(options?: ChelseaOptions): string;

/**
 * Resolve the `chelsea_node.node` path locally (never touches the
 * network) or throw ChelseaError. `Chelsea.create` and
 * `new ChelseaSync` add the first-use prebuild download on top.
 *
 * @param override Explicit path or options object; must exist when given.
 * @returns Absolute path of an existing addon binary.
 * @throws ChelseaError INTERNAL when no candidate exists.
 */
export function resolveAddonPath(override?: string | ChelseaOptions): string;

/**
 * Resolve the models directory (synchronous): explicit argument /
 * `options.models` / `$CHELSEA_MODELS` (must exist, used as-is) wins,
 * then a complete staged `<package>/models/` tree, then the verified
 * cache — filling a cold cache via a bounded child-process download
 * unless `options.downloadModels` is false.
 *
 * @param override Explicit path or options object; must exist when given.
 * @param options Options carrying an explicit `models` path and download/cache settings.
 * @returns Absolute models directory.
 * @throws ChelseaError INTERNAL when no candidate exists/is complete and downloading is disabled or fails.
 */
export function resolveModelsPath(
	override?: string | ChelseaOptions | null,
	options?: ChelseaOptions,
): string;

/**
 * Resolve the models directory asynchronously: same precedence as
 * {@link resolveModelsPath}, but a cold cache is filled in-process
 * (streaming download + verification, no child process).
 *
 * @param override Explicit path or options object; must exist when given.
 * @param options Options carrying an explicit `models` path and download/cache settings.
 * @returns Absolute models directory.
 * @throws ChelseaError INTERNAL when no candidate exists/is complete and downloading is disabled or fails. Rejects.
 */
export function resolveModelsPathAsync(
	override?: string | ChelseaOptions | null,
	options?: ChelseaOptions,
): Promise<string>;

/**
 * Ensure the pinned models are present and verified in the cache,
 * downloading any missing/corrupt files (asynchronous, in-process).
 * A complete verified cache resolves with zero network access.
 *
 * @param options Download/cache options.
 * @returns Absolute cached models directory (`<cache>/models-v1`).
 * @throws ChelseaError INTERNAL when downloading is disabled or any download/verification fails.
 */
export function ensureModelsDownloaded(
	options?: ChelseaOptions,
): Promise<string>;

/**
 * Synchronous form of {@link ensureModelsDownloaded} (cold caches are
 * filled by a bounded child-process downloader).
 *
 * @param options Download/cache options.
 * @returns Absolute cached models directory (`<cache>/models-v1`).
 * @throws ChelseaError INTERNAL when downloading is disabled or the downloader fails.
 */
export function ensureModelsDownloadedSync(options?: ChelseaOptions): string;

/**
 * Per-user models cache root (`$CHELSEA_CACHE_DIR`, else
 * `$XDG_CACHE_HOME/chelsea-core`, else `~/.cache/chelsea-core`).
 *
 * @param options Options carrying an explicit `cacheDir`.
 * @returns Absolute cache root path (creates nothing).
 */
export function getModelCacheDir(options?: ChelseaOptions): string;

/**
 * Cached pinned-models directory (`<cacheRoot>/models-v1`; pure path
 * math, creates nothing, downloads nothing).
 *
 * @param options Options carrying `cacheDir` / `modelBaseUrl` settings.
 * @returns Absolute cached models directory path.
 */
export function getCachedModelsDir(options?: ChelseaOptions): string;

/** Absolute path of the bundled `models/` directory in this package. */
export function getBundledModelsDir(): string;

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

// =========================================================================
// Phase 7: optional embedding catalog / file loader
// =========================================================================

/** Options for `registerEmbeddingFile` on Chelsea/ChelseaSync. */
export interface RegisterEmbeddingFileOptions {
	/** Optional 64-char lowercase hex SHA-256 pin for the file bytes. */
	sha256?: string;
	/** Replace an existing registry entry when true. */
	overwrite?: boolean;
}

/** One validated catalog entry (see docs/embeddings.md). */
export interface EmbeddingCatalogEntry {
	id: string;
	file: string;
	resolvedPath: string;
	engine: "meanvc2";
	dim: number;
	sha256: string | null;
	license: string | null;
	source: string | null;
}

/** Validated embedding catalog manifest. */
export interface EmbeddingCatalog {
	schemaVersion: number;
	baseDir: string;
	entries: EmbeddingCatalogEntry[];
}

/** File facts returned by loading/inspecting one embedding file. */
export interface LoadedEmbeddingFile {
	values: Float32Array;
	dim: number;
	bytes: number;
	sha256: string;
}

/** File facts returned by inspecting (without values) one embedding file. */
export interface EmbeddingFileInfo {
	dim: number;
	bytes: number;
	sha256: string;
}

/** Per-entry summary returned by `loadEmbeddingCatalog` (no values). */
export interface RegisteredEmbeddingSummary {
	id: string;
	file: string;
	engine: string;
	dim: number;
	sha256: string;
	license: string | null;
	source: string | null;
}

/** Options for `loadEmbeddingCatalog`. */
export interface LoadEmbeddingCatalogOptions {
	overwrite?: boolean;
	requireSha256?: boolean;
	expectedDim?: number;
}

/**
 * Parse + validate an embedding catalog manifest without registering
 * anything. Entry files are resolved against `baseDir`.
 */
export function parseEmbeddingCatalog(
	input: string | Buffer | object,
	baseDir?: string,
	options?: { expectedDim?: number },
): EmbeddingCatalog;

/**
 * Load + validate one embedding file (`.f32` raw f32le or restricted
 * `.npy`) in pure JavaScript.
 */
export function loadEmbeddingFile(
	file: string,
	options?: { expectedDim?: number },
): LoadedEmbeddingFile;

/** Inspect one embedding file (fully validated, values discarded). */
export function inspectEmbeddingFile(
	file: string,
	options?: { expectedDim?: number },
): EmbeddingFileInfo;

/**
 * Load a JSON embedding catalog and register every entry on `handle`.
 * All files/hashes are validated before the first registration.
 */
export function loadEmbeddingCatalog(
	handle: ChelseaHandle,
	catalogPath: string,
	options?: LoadEmbeddingCatalogOptions,
): Promise<{ ids: string[]; entries: RegisteredEmbeddingSummary[] }>;

// =========================================================================
// Phase 9: built-in embedding catalog (seven allowlisted MeanVC2 voices)
// =========================================================================

/** Options for `registerBuiltinEmbedding` on Chelsea/ChelseaSync. */
export interface RegisterBuiltinEmbeddingOptions {
	/** Replace an existing registry entry when true. */
	overwrite?: boolean;
}

/** One built-in embedding entry (see docs/embeddings.md). */
export interface BuiltinEmbeddingEntry {
	id: string;
	file: string;
	engine: "meanvc2";
	dim: number;
	bytes: number;
	sha256: string;
	license: string | null;
	source: string | null;
}

/** Loaded built-in embedding values plus facts. */
export interface LoadedBuiltinEmbedding {
	id: string;
	values: Float32Array;
	dim: number;
	bytes: number;
	sha256: string;
	license: string | null;
	source: string | null;
}

/** Facts returned by inspecting one built-in embedding. */
export interface BuiltinEmbeddingInfo {
	id: string;
	dim: number;
	bytes: number;
	sha256: string;
}

/**
 * List the seven built-in embeddings in catalog order (pure
 * JavaScript over the bundled files; the addon is not needed).
 *
 * @returns Entries with id/file/engine/dim/bytes/sha256 + provenance notes.
 * @throws ChelseaError INVALID_ARGUMENT if bundled data fails verification.
 */
export function listBuiltinEmbeddings(): BuiltinEmbeddingEntry[];

/**
 * Inspect one built-in embedding without returning duplicate values.
 *
 * @param id Built-in embedding id.
 * @returns Built-in facts.
 * @throws ChelseaError INVALID_ARGUMENT on empty id; NOT_FOUND when unknown.
 */
export function inspectBuiltinEmbedding(id: string): BuiltinEmbeddingInfo;

/**
 * Load one built-in embedding's values (verified against its SHA-256 pin).
 *
 * @param id Built-in embedding id.
 * @returns Loaded built-in + facts.
 * @throws ChelseaError INVALID_ARGUMENT on empty id; NOT_FOUND when unknown.
 */
export function loadBuiltinEmbedding(id: string): LoadedBuiltinEmbedding;

/**
 * Register every built-in embedding on `handle` (sync or async).
 *
 * @param handle Ready Chelsea handle.
 * @param options Optional overwrite flag.
 * @returns Registered ids + per-entry facts (no values).
 * @throws ChelseaError INVALID_ARGUMENT on handle/data problems.
 */
export function loadBuiltinCatalog(
	handle: ChelseaHandle,
	options?: { overwrite?: boolean },
): Promise<{ ids: string[]; entries: BuiltinEmbeddingEntry[] }>;

// =========================================================================
// Phase 5: Web Streams adapters + offline WAV conversion
// =========================================================================

/**
 * Options shared by the Web Streams factories.
 *
 * The adapters sit on top of the asynchronous `Chelsea` worker (no
 * duplicated inference). Input chunks may be any size; samples are
 * reassembled into 960-sample frames. Both factories pass explicit
 * queuing strategies (writable HWM 1, readable HWM 16) — with the
 * WHATWG default readable HWM of 0, `transform()` would not run until
 * a read is pending and write-first consumers would deadlock. Read
 * concurrently with writing (pipeTo / for-await).
 */
export interface ChelseaTransformOptions {
	/**
	 * Observability/testing hook invoked (and awaited) immediately
	 * before each frame is handed to the engine. The frame is a view
	 * into the adapter's assembly buffer and is only valid during the
	 * call. Throwing/rejecting errors the stream.
	 */
	onFrame?: (frame: Float32Array) => void | Promise<void>;
	/**
	 * End-of-stream handling of a final partial (<960-sample) frame:
	 * `"pad"` zero-pads and processes it (default), `"truncate"`
	 * drops it, `"error"` errors the stream with INVALID_ARGUMENT.
	 * For the PCM adapter the same policy first resolves a trailing
	 * partial f32le sample (1–3 bytes).
	 */
	finalFramePolicy?: "pad" | "truncate" | "error";
	/**
	 * When true (default), call `finish()` at flush and enqueue its
	 * drain tail. When false, `finish()` is skipped entirely and the
	 * ending is truncated by the tail's worth of audio. Output length
	 * is engine-native either way (no length == input promise).
	 */
	allowFinishTail?: boolean;
}

/**
 * Create a `TransformStream` over an async handle: `Float32Array`
 * chunks in (any size), `Float32Array` chunks out (engine-native
 * lengths, in order). A chunk's `write()` promise resolves after its
 * complete frames were processed and outputs enqueued (subject to the
 * readable HWM backpressure). Cancelling the readable side stops the
 * pipeline (in-flight output dropped, queued writes reject
 * INVALID_STATE) WITHOUT closing the handle — call `reset()` before
 * reuse. Engine errors (including `close()` mid-stream) error the
 * stream with that `ChelseaError`.
 *
 * @param handle Ready handle from `Chelsea.create()`.
 * @param options See ChelseaTransformOptions.
 * @returns Stream pair (readable/writable).
 * @throws ChelseaError INVALID_ARGUMENT on a bad handle/options.
 *
 * @example
 * ```ts
 * const { readable, writable } = createChelseaTransformStream(v);
 * const draining = readable.pipeTo(new WritableStream());
 * await writable.getWriter().write(new Float32Array(480));
 * ```
 */
export function createChelseaTransformStream(
	handle: Chelsea,
	options?: ChelseaTransformOptions,
): TransformStream<Float32Array, Float32Array>;

/**
 * Byte adapter over an async handle with an explicit format:
 * little-endian float32, mono, 48 kHz (`f32le`) in and out. Bytes may
 * arrive in any split (including inside a 4-byte sample; partial
 * samples carry across chunks). Non-finite decoded samples error the
 * stream with INVALID_ARGUMENT. Output chunks correspond 1:1 to
 * engine output chunks, encoded f32le.
 *
 * @param handle Ready handle from `Chelsea.create()`.
 * @param options See ChelseaTransformOptions.
 * @returns Stream pair (readable/writable, both byte chunks).
 * @throws ChelseaError INVALID_ARGUMENT on a bad handle/options.
 *
 * @example
 * ```ts
 * const { readable, writable } = createChelseaPcmTransformStream(v);
 * await writable.getWriter().write(new Uint8Array([0, 0, 0, 0])); // 0.0
 * ```
 */
export function createChelseaPcmTransformStream(
	handle: Chelsea,
	options?: ChelseaTransformOptions,
): TransformStream<Uint8Array, Uint8Array>;

/**
 * Summary of a decoded WAV file (see {@link decodeWav}).
 */
export interface DecodedWav {
	/** Mono samples (downmixed, resampled to 48 kHz when needed), finite. */
	samples: Float32Array;
	/** Input channel count (1 or 2). */
	channels: number;
	/** Input sample rate (Hz), pre-resample. */
	sampleRate: number;
	/** Resolved audio format kind. */
	format: "pcm" | "float";
	/** Input bits per sample. */
	bitsPerSample: number;
	/** Sample frames in the file (per channel, pre-resample). */
	inputFrames: number;
}

/**
 * Options for {@link encodeWav}.
 */
export interface EncodeWavOptions {
	/** `"pcm16"` (default; clamped/rounded) or `"float32"` (raw). */
	format?: "pcm16" | "float32";
}

/**
 * Decode WAV bytes to mono 48 kHz float samples. Supported input:
 * integer PCM 8/16/24/32-bit and IEEE float 32/64-bit (optionally
 * WAVE_FORMAT_EXTENSIBLE wrapping them); 1 channel (as-is) or
 * 2 channels (averaged); any rate 8000…192000 Hz (48000 passes
 * through, others linear-resampled — documented convenience
 * resampler, not high-quality SRC).
 *
 * @param input Complete WAV file bytes (Buffer/Uint8Array).
 * @returns Decoded mono samples plus input metadata.
 * @throws ChelseaError INVALID_ARGUMENT on unsupported/malformed input.
 */
export function decodeWav(input: Buffer | Uint8Array): DecodedWav;

/**
 * Encode mono samples as a canonical 48 kHz WAV file.
 *
 * @param samples Finite mono samples (any length, incl. 0).
 * @param options Output format (`"pcm16"` default or `"float32"`).
 * @returns Complete WAV file bytes.
 * @throws ChelseaError INVALID_ARGUMENT on bad samples/format.
 */
export function encodeWav(
	samples: Float32Array,
	options?: EncodeWavOptions,
): Buffer;

/**
 * Options for {@link convertWav}.
 */
export interface ConvertWavOptions {
	/** Output WAV format (default `"pcm16"`, 48 kHz mono). */
	outputFormat?: "pcm16" | "float32";
	/**
	 * When true, skip the engine `finish()` tail (truncated ending).
	 * Default false (tail kept; identical to the frame API).
	 */
	dropFinishTail?: boolean;
	/**
	 * In-flight `process()` calls, integer 1…64 (default 16). Results
	 * are identical for every depth (per-handle FIFO on the worker);
	 * issue-ahead only overlaps message-passing overhead.
	 */
	pipelineDepth?: number;
}

/**
 * Wall-clock phase timings (ms) from {@link convertWav}. `ioMs` covers
 * only materializing the caller's byte view (the caller's own
 * `node:fs/promises` read is outside the API and not timed here);
 * `convertMs` is the inference loop behind RTF.
 */
export interface ConvertWavTimings {
	/** Input byte materialization (excludes caller file IO). */
	ioMs: number;
	/** WAV decode + downmix + resample. */
	decodeMs: number;
	/** Option validation + engine `reset()`. */
	initMs: number;
	/** Inference loop (`process()` frames + `finish()` when kept). */
	convertMs: number;
	/** Output concatenation + WAV encode. */
	encodeMs: number;
	/** End-to-end inside `convertWav`. */
	totalMs: number;
}

/**
 * Statistics from {@link convertWav}.
 */
export interface ConvertWavStats {
	/** Input rate (Hz), pre-resample. */
	inputSampleRate: number;
	/** Input channels (1 or 2). */
	inputChannels: number;
	/** Input bits per sample. */
	inputFormatBits: number;
	/** Input sample frames (per channel, pre-resample). */
	inputFrames: number;
	/** Mono samples fed to the engine (post-resample, pre-pad). */
	inputSamples: number;
	/** Engine `process()` calls (incl. zero-padded final frame). */
	frames: number;
	/** Output samples encoded (process outputs + finish tail unless dropped). */
	outputSamples: number;
	/** `outputSamples / 48000`. */
	outputSeconds: number;
	/**
	 * `convertMs / (outputSeconds × 1000)`; < 1 is faster than real
	 * time. Makes no comparison or promise relative to any other
	 * engine.
	 */
	rtf: number;
	/** Whether the `finish()` tail was included in the output. */
	finishTailKept: boolean;
}

/**
 * Result of {@link convertWav}.
 */
export interface ConvertWavResult {
	/** Encoded 48 kHz mono WAV bytes. */
	wav: Buffer;
	/** Phase wall-clock timings (ms). */
	timings: ConvertWavTimings;
	/** Frame/sample counts and RTF. */
	stats: ConvertWavStats;
}

/**
 * Convert a complete WAV file offline on an async handle: decode →
 * (downmix/resample to 48 kHz mono) → frame pipeline → encode.
 * Accepts `Buffer`/`Uint8Array` bytes (e.g. from
 * `node:fs/promises.readFile`); caller file IO is outside this API.
 * No real-time pacing is applied. Output length is engine-native
 * (lookahead + drain tail), never promised equal to input length.
 * The handle is `reset()` first and left in the finished state;
 * call `convertWav` again (it resets itself) or `reset()` before
 * direct reuse.
 *
 * @param handle Ready handle from `Chelsea.create()`.
 * @param inputBytes Complete WAV file bytes.
 * @param options See ConvertWavOptions.
 * @returns WAV bytes, phase timings, stats.
 * @throws ChelseaError INVALID_ARGUMENT on unsupported input/options;
 *   INVALID_STATE/INTERNAL from the engine. Rejects (never throws sync).
 *
 * @example
 * ```ts
 * import { readFile, writeFile } from 'node:fs/promises';
 * const { wav, timings, stats } = await convertWav(v, await readFile('in.wav'));
 * await writeFile('out.wav', wav);
 * ```
 */
export function convertWav(
	handle: Chelsea,
	inputBytes: Buffer | Uint8Array,
	options?: ConvertWavOptions,
): Promise<ConvertWavResult>;
