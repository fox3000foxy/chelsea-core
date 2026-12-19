"use strict";

/**
 * Bounded child downloader for the synchronous ChelseaSync first use.
 *
 * Invoked by `lib/models.cjs` (`ensureModelsDownloadedSync`) via
 * `spawnSync` with a wall-clock cap; also runnable directly for
 * pre-seeding the cache. Downloads/verifies the pinned models into
 * the cache exactly like the async path (it IS the async path, in a
 * throwaway process), prints progress to stderr (TTY only unless
 * forced/silent rules say otherwise), and prints exactly one JSON
 * line to stdout on success: `{"ok":true,"dir":"<modelsDir>"}`.
 *
 * Usage:
 *   node lib/download-models.cjs [--cache-dir DIR] [--tag TAG]
 *     [--base-url URL] [--catalog FILE] [--silent]
 *     [--timeout-ms N] [--lock-timeout-ms N]
 *
 * Exit codes: 0 success, 1 download/verification failure, 2 usage.
 */

const { ensureModelsDownloaded, loadCatalog } = require("./models.cjs");

/**
 * Parse `--flag value` / `--flag` arguments.
 *
 * @param {string[]} argv CLI arguments (without node/script).
 * @returns {{ flags: Map<string, string | true> }} Parsed flags.
 */
function parseArgs(argv) {
	/** @type {Map<string, string | true>} */
	const flags = new Map();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) break;
		if (!arg.startsWith("--")) {
			throw new Error(`unexpected argument: ${arg}`);
		}
		const name = arg.slice(2);
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags.set(name, next);
			i++;
		} else {
			flags.set(name, true);
		}
	}
	return { flags };
}

/**
 * CLI entry point.
 *
 * @returns {Promise<number>} Process exit code.
 */
async function main() {
	let flags;
	try {
		({ flags } = parseArgs(process.argv.slice(2)));
	} catch (e) {
		console.error(
			`chelsea-core model downloader: ${e instanceof Error ? e.message : e}`,
		);
		return 2;
	}
	/**
	 * @param {string} name Flag name.
	 * @returns {string | undefined} Flag value when it carries one.
	 */
	const str = (name) => {
		const v = flags.get(name);
		return typeof v === "string" ? v : undefined;
	};
	/**
	 * @param {string} name Flag name.
	 * @returns {number | undefined} Parsed positive integer timeout.
	 */
	const num = (name) => {
		const v = str(name);
		if (v === undefined) return undefined;
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
	};
	try {
		if (str("catalog")) {
			// Validate early so a bad catalog path fails before any I/O.
			loadCatalog(str("catalog"));
		}
		const dir = await ensureModelsDownloaded({
			cacheDir: str("cache-dir"),
			modelTag: str("tag"),
			modelBaseUrl: str("base-url"),
			catalog: str("catalog"),
			silent: flags.has("silent") ? true : undefined,
			downloadTimeoutMs: num("timeout-ms"),
			lockTimeoutMs: num("lock-timeout-ms"),
		});
		process.stdout.write(`${JSON.stringify({ ok: true, dir })}\n`);
		return 0;
	} catch (e) {
		console.error(
			`chelsea-core model downloader: ${e instanceof Error ? e.message : e}`,
		);
		return 1;
	}
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((e) => {
		console.error(
			`chelsea-core model downloader: ${e instanceof Error ? e.message : e}`,
		);
		process.exitCode = 1;
	});
