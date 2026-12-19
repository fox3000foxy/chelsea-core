"use strict";

/**
 * Bounded child downloader for the synchronous ChelseaSync first use
 * of the native prebuild.
 *
 * Invoked by `lib/native.cjs` (`ensureNativeDownloadedSync`) via
 * `spawnSync` with a wall-clock cap; also runnable directly for
 * pre-seeding the cache. Downloads/verifies the pinned archive for
 * one platform tag and safely extracts it exactly like the async
 * path (it IS the async path, in a throwaway process), prints
 * progress to stderr (TTY only unless forced/silent rules say
 * otherwise), and prints exactly one JSON line to stdout on success:
 * `{"ok":true,"dir":"<slotDir>","addon":"<addonPath>"}`.
 *
 * Usage:
 *   node lib/download-native.cjs [--cache-dir DIR] [--tag TAG]
 *     [--base-url URL] [--catalog FILE] [--platform-tag TAG]
 *     [--platform P] [--arch A] [--libc L] [--silent]
 *     [--timeout-ms N] [--lock-timeout-ms N]
 *
 * Exit codes: 0 success, 1 download/verification failure, 2 usage.
 */

const path = require("node:path");
const { ensureNativeDownloaded, loadNativeCatalog } = require("./native.cjs");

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
			`chelsea-core native downloader: ${e instanceof Error ? e.message : e}`,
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
			loadNativeCatalog(str("catalog"));
		}
		const dir = await ensureNativeDownloaded({
			cacheDir: str("cache-dir"),
			nativeTag: str("tag"),
			nativeBaseUrl: str("base-url"),
			nativeCatalog: str("catalog"),
			nativePlatformTag: str("platform-tag"),
			nativePlatform: str("platform"),
			nativeArch: str("arch"),
			nativeLibc: str("libc"),
			silent: flags.has("silent") ? true : undefined,
			downloadTimeoutMs: num("timeout-ms"),
			lockTimeoutMs: num("lock-timeout-ms"),
		});
		process.stdout.write(
			`${JSON.stringify({ ok: true, dir, addon: path.join(dir, "chelsea_node.node") })}\n`,
		);
		return 0;
	} catch (e) {
		console.error(
			`chelsea-core native downloader: ${e instanceof Error ? e.message : e}`,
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
			`chelsea-core native downloader: ${e instanceof Error ? e.message : e}`,
		);
		process.exitCode = 1;
	});
