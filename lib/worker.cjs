"use strict";

/**
 * Worker entry for the asynchronous `Chelsea` API. Runs the addon on this
 * thread (never the caller's event loop) and owns the single native
 * handle; messages are handled one at a time, so native calls are
 * serialized per handle. Errors are transferred as { message, code },
 * where `code` is the numeric CHELSEA_ERR_* value when the addon
 * provided one.
 */

const { parentPort, workerData } = require("node:worker_threads");

if (!parentPort) {
	throw new Error(
		"chelsea worker: parentPort is unavailable (not a worker thread?)",
	);
}
const port = parentPort;

/** @type {Record<string, Function> | null} */
let addon = null;
/** @type {unknown} */
let handle = null;
/** @type {unknown} */
let loadError = null;
try {
	addon = require(workerData.addon);
} catch (e) {
	loadError = e;
}

/**
 * Handle one RPC message from the main thread.
 *
 * @param {{ id: number, op: string, args: Array<unknown> }} msg
 *   Request id, addon operation, and arguments (`create` receives
 *   `[models, target]`; every other op is called as `addon[op](handle, …args)`).
 * @returns {void} Replies `{ id, result }` or `{ id, error: { message, code } }`.
 */
port.on("message", ({ id, op, args }) => {
	try {
		if (loadError) throw loadError;
		if (!addon) throw new Error("chelsea worker: addon failed to load");
		/** @type {unknown} */
		let result;
		if (op === "create") {
			const create = /** @type {Function} */ (addon.create);
			handle = create(...args);
		} else {
			if (!handle) {
				const err = /** @type {Error & { code?: number }} */ (
					new Error("Closed engine")
				);
				err.code = -2; // CHELSEA_ERR_INVALID_STATE
				throw err;
			}
			const fn = addon[op];
			if (typeof fn !== "function") throw new Error(`Unknown operation ${op}`);
			result = fn(handle, ...args);
			if (op === "close") handle = null;
		}
		port.postMessage({ id, result });
	} catch (e) {
		const errObj = /** @type {{ message?: unknown, code?: unknown } | null} */ (
			e && typeof e === "object" ? e : null
		);
		port.postMessage({
			id,
			error: {
				message:
					errObj && typeof errObj.message === "string" && errObj.message
						? errObj.message
						: String(e),
				code: errObj && typeof errObj.code === "number" ? errObj.code : -5, // CHELSEA_ERR_INTERNAL
			},
		});
	}
});
