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
 * `code` is the numeric C ABI code; `errorName` is its short label.
 */
export class ChelseaError extends Error {
  readonly code: number;
  readonly errorName: string;
  readonly cause?: unknown;
  constructor(code: number, message: string, options?: { cause?: unknown });
}

/** Samples per `process()` frame: exactly 960 mono samples at 48 kHz. */
export const FRAME_SAMPLES: 960;

export interface ChelseaOptions {
  /**
   * Explicit path to `chelsea_node.node`. Overrides $CHELSEA_ADDON and
   * the default search order (prebuilds/, build/Release/, package root).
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

  /** Process exactly 960 mono Float32 samples at 48 kHz. */
  process(frame: Float32Array): Promise<Float32Array> | Float32Array;
  /**
   * Drain with 1.2 s of zero padding (including the synthetic tail).
   * A second call returns an empty array. Reset before reuse.
   */
  finish(): Promise<Float32Array> | Float32Array;
  /** Reset all streaming/filter state and clear the finished flag. */
  reset(): Promise<void> | void;
  /**
   * Reconfigure steps/past/future/pitch and stages; resets streaming
   * state. Invalid options fail without mutating handle state.
   */
  configure(options?: ConfigureOptions): Promise<void> | void;
  /** Enable adaptive pitch with a CREPE model path, or disable with null/''. */
  adaptive(model?: string | null): Promise<void> | void;
  /**
   * Direct embedding API: load `target` (embeddingDim finite floats)
   * into the engine and reset; clears any registry selection.
   */
  setTarget(target: Float32Array): Promise<void> | void;
  /** Alias of setTarget(), kept from the original Node binding. */
  target(values: Float32Array): Promise<void> | void;

  // -- Embedding registry (mirrors chelsea_audio_embedding_*) -------------
  /** Copy an embedding into the registry (finite + exact dim required). */
  registerEmbedding(name: string, values: Float32Array, overwrite?: boolean): Promise<void> | void;
  embeddingExists(name: string): Promise<boolean> | boolean;
  embeddingCount(): Promise<number> | number;
  /** Registered names, sorted. */
  embeddingList(): Promise<string[]> | string[];
  /** Copy of a registered embedding. NOT_FOUND for unknown names. */
  getEmbedding(name: string): Promise<Float32Array> | Float32Array;
  /** Currently selected registry name ('' when a direct target is loaded). */
  selectedEmbedding(): Promise<string> | string;
  /** Rejected for the selected embedding until another is loaded. */
  removeEmbedding(name: string): Promise<void> | void;
  /** Copy a registered embedding into the engine and reset. */
  selectEmbedding(name: string): Promise<void> | void;

  /** Idempotent. Releases the native handle exactly once. */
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
 */
export class Chelsea implements ChelseaHandle {
  static create(models: string, target: Float32Array, options?: ChelseaOptions): Promise<Chelsea>;

  readonly addonPath: string;
  readonly embeddingDim: number;
  readonly abiVersion: number;
  readonly closed: boolean;

  process(frame: Float32Array): Promise<Float32Array>;
  finish(): Promise<Float32Array>;
  reset(): Promise<void>;
  configure(options?: ConfigureOptions): Promise<void>;
  adaptive(model?: string | null): Promise<void>;
  setTarget(target: Float32Array): Promise<void>;
  target(values: Float32Array): Promise<void>;

  registerEmbedding(name: string, values: Float32Array, overwrite?: boolean): Promise<void>;
  embeddingExists(name: string): Promise<boolean>;
  embeddingCount(): Promise<number>;
  embeddingList(): Promise<string[]>;
  getEmbedding(name: string): Promise<Float32Array>;
  selectedEmbedding(): Promise<string>;
  removeEmbedding(name: string): Promise<void>;
  selectEmbedding(name: string): Promise<void>;

  close(): Promise<void>;
}

/**
 * Synchronous handle: calls the addon directly on the calling thread.
 * Simpler and deterministic, but blocks the event loop for the duration
 * of each inference call. One handle must be used from one thread at a
 * time. `close()` is idempotent.
 */
export class ChelseaSync implements ChelseaHandle {
  constructor(models: string, target: Float32Array, options?: ChelseaOptions);

  readonly addonPath: string;
  readonly embeddingDim: number;
  readonly abiVersion: number;
  readonly closed: boolean;

  process(frame: Float32Array): Float32Array;
  finish(): Float32Array;
  reset(): void;
  configure(options?: ConfigureOptions): void;
  adaptive(model?: string | null): void;
  setTarget(target: Float32Array): void;
  target(values: Float32Array): void;

  registerEmbedding(name: string, values: Float32Array, overwrite?: boolean): void;
  embeddingExists(name: string): boolean;
  embeddingCount(): number;
  embeddingList(): string[];
  getEmbedding(name: string): Float32Array;
  selectedEmbedding(): string;
  removeEmbedding(name: string): void;
  selectEmbedding(name: string): void;

  close(): void;
}

/** `await createChelsea(m, t, opts)` === `await Chelsea.create(m, t, opts)`. */
export function createChelsea(models: string, target: Float32Array, options?: ChelseaOptions): Promise<Chelsea>;

/** `createChelseaSync(m, t, opts)` === `new ChelseaSync(m, t, opts)`. */
export function createChelseaSync(models: string, target: Float32Array, options?: ChelseaOptions): ChelseaSync;

/** Resolve the addon path (see ChelseaOptions.addon / $CHELSEA_ADDON). */
export function resolveAddonPath(override?: string | ChelseaOptions): string;

/** Speaker-embedding dimension reported by the loaded addon. */
export function getEmbeddingDim(addonOverride?: string | ChelseaOptions): number;

/** Packed ABI version ((major<<16)|(minor<<8)|patch) reported by the addon. */
export function getAbiVersion(addonOverride?: string | ChelseaOptions): number;

/** Deterministic synthetic embedding (dim 0 = 1, rest 0); tests only. */
export function syntheticEmbedding(dim?: number): Float32Array;
