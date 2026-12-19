"use strict";

/**
 * Shared error types, codes, and validation helpers for chelsea-core.
 *
 * This module is an implementation detail of the package: `lib/index.cjs`,
 * `lib/stream.cjs`, and `lib/wav.cjs` all build on the same
 * {@link ChelseaError} class and the same numeric codes so that
 * `instanceof ChelseaError` holds no matter which entry point raised the
 * error. It is not part of the documented public API surface beyond the
 * re-exports in `lib/index.cjs`.
 *
 * Codes mirror `CHELSEA_ERR_*` in the native `chelsea.h` ABI:
 * `-1` invalid argument, `-2` invalid state, `-3` not found,
 * `-4` already exists, `-5` internal.
 */

// Error codes mirror CHELSEA_ERR_* in chelsea.h.
const ChelseaErrorCode = Object.freeze({
	OK: 0,
	INVALID_ARGUMENT: -1,
	INVALID_STATE: -2,
	NOT_FOUND: -3,
	ALREADY_EXISTS: -4,
	INTERNAL: -5,
});

/** @type {Record<number, string>} */
const ERROR_NAMES = {
	[ChelseaErrorCode.INVALID_ARGUMENT]: "invalid argument",
	[ChelseaErrorCode.INVALID_STATE]: "invalid state",
	[ChelseaErrorCode.NOT_FOUND]: "not found",
	[ChelseaErrorCode.ALREADY_EXISTS]: "already exists",
	[ChelseaErrorCode.INTERNAL]: "internal error",
};

/** Samples per `process()` frame (960 mono samples @ 48 kHz). */
const FRAME_SAMPLES = 960;

/**
 * Error thrown/rejected by all chelsea-core calls.
 *
 * `code` mirrors the numeric `CHELSEA_ERR_*` C ABI codes (`-1` invalid
 * argument, `-2` invalid state, `-3` not found, `-4` already exists,
 * `-5` internal); `errorName` is the short human-readable label.
 *
 * @example
 * ```js
 * try {
 *   await v.process(frame);
 * } catch (e) {
 *   if (e instanceof ChelseaError) console.error(e.code, e.errorName, e.message);
 * }
 * ```
 */
class ChelseaError extends Error {
	/**
	 * @param {number} code Numeric `CHELSEA_ERR_*` code.
	 * @param {string} [message] Native/validation detail appended to the label.
	 * @param {{ cause?: unknown }} [options] Optional underlying cause.
	 * @throws {never} Never throws; constructs the error object.
	 */
	constructor(code, message, options) {
		const name = ERROR_NAMES[code] || "error";
		super(
			message
				? `Chelsea ${name} (${code}): ${message}`
				: `Chelsea ${name} (${code})`,
		);
		this.name = "ChelseaError";
		this.code = code;
		this.errorName = name;
		if (options && "cause" in options) this.cause = options.cause;
	}
}

/**
 * Wrap any addon-thrown value in a {@link ChelseaError}.
 *
 * @param {unknown} e Value thrown by the native addon.
 * @returns {ChelseaError} The original error if already a ChelseaError,
 *   otherwise a new ChelseaError preserving `code`/`message` when present.
 */
function wrapNativeError(e) {
	if (e instanceof ChelseaError) return e;
	const err = /** @type {{ code?: unknown, message?: unknown } | null} */ (
		e && typeof e === "object" ? e : null
	);
	const code =
		err && typeof err.code === "number" ? err.code : ChelseaErrorCode.INTERNAL;
	const message =
		err && typeof err.message === "string" && err.message
			? err.message
			: String(e);
	return new ChelseaError(code, message, { cause: e });
}

// --- Validation (mirrors the C ABI checks; native re-validates) ---------

/**
 * Build an INVALID_ARGUMENT ChelseaError.
 *
 * @param {string} message Validation detail.
 * @returns {ChelseaError} Error with code INVALID_ARGUMENT (-1).
 */
function invalidArg(message) {
	return new ChelseaError(ChelseaErrorCode.INVALID_ARGUMENT, message);
}

/**
 * Validate the models-directory argument.
 *
 * @param {unknown} models Candidate models path.
 * @returns {void}
 * @throws {ChelseaError} INVALID_ARGUMENT when empty/non-string.
 */
function assertModels(models) {
	if (typeof models !== "string" || models.length === 0) {
		throw invalidArg("Models path must be a non-empty string");
	}
}

/**
 * Validate an exact-length finite Float32Array.
 *
 * @param {unknown} value Candidate array.
 * @param {number} expected Required length.
 * @param {string} what Human-readable label used in the error message.
 * @returns {void}
 * @throws {ChelseaError} INVALID_ARGUMENT on wrong type/length or non-finite.
 */
function assertFloat32Array(value, expected, what) {
	if (!(value instanceof Float32Array) || value.length !== expected) {
		const candidate =
			/** @type {{ length?: unknown, constructor?: { name?: string } } | null} */ (
				value && typeof value === "object" ? value : null
			);
		const got =
			candidate && typeof candidate.length === "number"
				? `${candidate.constructor ? candidate.constructor.name : typeof value}(${candidate.length})`
				: typeof value;
		throw invalidArg(
			`Invalid Float32Array length or type: ${what} must be a Float32Array of exactly ${expected} samples (got ${got})`,
		);
	}
	for (let i = 0; i < value.length; i++) {
		if (!Number.isFinite(value[i])) {
			throw invalidArg(
				`${what} must contain only finite values (index ${i} is ${value[i]})`,
			);
		}
	}
}

/**
 * Validate finite values in a Float32Array of any length.
 *
 * @param {Float32Array} value Samples to check.
 * @param {string} what Human-readable label used in the error message.
 * @returns {void}
 * @throws {ChelseaError} INVALID_ARGUMENT on the first non-finite sample.
 */
function assertFiniteSamples(value, what) {
	for (let i = 0; i < value.length; i++) {
		if (!Number.isFinite(value[i])) {
			throw invalidArg(
				`${what} must contain only finite values (index ${i} is ${value[i]})`,
			);
		}
	}
}

/**
 * Validate an embedding-registry name.
 *
 * @param {unknown} name Candidate embedding name.
 * @returns {void}
 * @throws {ChelseaError} INVALID_ARGUMENT when empty/non-string.
 */
function assertName(name) {
	if (typeof name !== "string" || name.length === 0) {
		throw invalidArg("Embedding name must be a non-empty string");
	}
}

/**
 * Whether a value looks like an async (worker-backed) Chelsea handle:
 * an object with promise-returning `process`/`finish`/`reset` methods.
 * This is the structural contract the stream/WAV adapters are built on;
 * the public factories in `lib/index.cjs` additionally require a real
 * `Chelsea` instance.
 *
 * @param {unknown} handle Candidate handle.
 * @returns {boolean} True when the structural contract holds.
 */
function isAsyncHandle(handle) {
	if (!handle || typeof handle !== "object") return false;
	const h =
		/** @type {{ process?: unknown, finish?: unknown, reset?: unknown }} */ (
			handle
		);
	return (
		typeof h.process === "function" &&
		typeof h.finish === "function" &&
		typeof h.reset === "function"
	);
}

/**
 * Throw INVALID_ARGUMENT unless `handle` satisfies the async-handle
 * structural contract (see {@link isAsyncHandle}).
 *
 * @param {unknown} handle Candidate handle.
 * @param {string} what Factory name used in the error message.
 * @returns {void}
 * @throws {ChelseaError} INVALID_ARGUMENT when the contract does not hold.
 */
function assertAsyncHandle(handle, what) {
	if (!isAsyncHandle(handle)) {
		throw invalidArg(
			`${what} requires an asynchronous Chelsea handle (created via Chelsea.create())`,
		);
	}
}

module.exports = {
	ChelseaError,
	ChelseaErrorCode,
	FRAME_SAMPLES,
	wrapNativeError,
	invalidArg,
	assertModels,
	assertFloat32Array,
	assertFiniteSamples,
	assertName,
	isAsyncHandle,
	assertAsyncHandle,
};
