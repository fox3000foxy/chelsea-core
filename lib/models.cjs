"use strict";

/**
 * First-use model download for chelsea-core (models-v1 distribution).
 *
 * The npm tarball deliberately carries NO ONNX weights (the 220 MB
 * bundled-models tarball exceeded npm's publish size limit, HTTP 413).
 * Instead it ships `models/catalog.json` (pinned file names, byte
 * sizes, and SHA-256 digests) plus the model license texts. On first
 * use the five pinned files are fetched from the dedicated GitHub
 * release `models-v1` and cached under the per-user cache directory:
 *
 *   $CHELSEA_CACHE_DIR, else $XDG_CACHE_HOME/chelsea-core, else
 *   ~/.cache/chelsea-core        (then a `models-v1/` subdirectory)
 *
 * Guarantees:
 * - Offline reuse: a complete, size+SHA-256-verified cache is used
 *   with zero network access; corrupt or truncated entries are
 *   detected and re-downloaded.
 * - Integrity: every download is streamed to a temporary file in the
 *   cache directory (never buffered whole in memory), hash-verified
 *   while streaming, and atomically renamed into place only after the
 *   pinned size and SHA-256 match.
 * - Concurrency: an in-process promise dedupe plus a cross-process
 *   lock directory make parallel first uses (threads, processes,
 *   `Promise.all`) converge on one download per file.
 * - Progress: a tqdm-like single-line bar on stderr when attached to
 *   a TTY (auto-disabled for pipes/non-interactive runs); `silent`
 *   (option or `$CHELSEA_MODELS_SILENT`) suppresses it entirely, and
 *   `onProgress` callbacks always fire regardless of terminal output.
 * - Bounded: redirect hops, per-request inactivity timeout, lock wait
 *   timeout, and stale-lock stealing are all capped; failed downloads
 *   remove their temporary files.
 *
 * Explicit user models (`options.models` / `$CHELSEA_MODELS` /
 * positional models argument, resolved in `lib/index.cjs`) never pass
 * through this module: they are used exactly as given, with no
 * download and no hash enforcement.
 *
 * The synchronous entry point (`ensureModelsDownloadedSync`) exists
 * for `ChelseaSync`: a cold cache is filled by a bounded child
 * process (`lib/download-models.cjs`) so the calling event loop is
 * not asked to do async work it cannot await. A warm cache or a
 * bundled development tree needs no child at all.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ChelseaError, ChelseaErrorCode, invalidArg } = require("./errors.cjs");

/** Default GitHub release tag carrying the five pinned ONNX assets. */
const DEFAULT_MODEL_TAG = "models-v1";
/** Default socket-inactivity timeout per download request (ms). */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120000;
/** Default cross-process lock wait (ms) before failing. */
const DEFAULT_LOCK_TIMEOUT_MS = 15 * 60 * 1000;
/** Locks older than this are considered abandoned and stolen (ms). */
const DEFAULT_STALE_LOCK_MS = 20 * 60 * 1000;
/** Default wall-clock cap for the synchronous child downloader (ms). */
const DEFAULT_CHILD_TIMEOUT_MS = 15 * 60 * 1000;
/** Maximum redirect hops followed per file. */
const MAX_REDIRECTS = 5;

/**
 * One pinned model entry from `models/catalog.json`.
 *
 * @typedef {object} ModelCatalogEntry
 * @property {string} id Short model id (e.g. "fbank").
 * @property {string} file Bare file name (e.g. "fbank.onnx").
 * @property {number} bytes Exact expected byte size.
 * @property {string} sha256 Expected lowercase hex SHA-256 (64 chars).
 */

/**
 * Progress event emitted while downloading.
 *
 * @typedef {object} ModelDownloadProgress
 * @property {string} file Bare file name being downloaded.
 * @property {number} downloadedBytes Bytes written so far.
 * @property {number} totalBytes Expected total bytes (catalog pin).
 * @property {number} percent Completion 0..100.
 * @property {number} bytesPerSecond Smoothed throughput estimate.
 * @property {boolean} done True on the final event for this file.
 */

/**
 * Options shared by the ensure/resolve helpers in this module.
 *
 * @typedef {object} ModelDownloadOptions
 * @property {string} [cacheDir] Cache root override (else
 *   `$CHELSEA_CACHE_DIR`, else `$XDG_CACHE_HOME/chelsea-core`, else
 *   `~/.cache/chelsea-core`).
 * @property {string} [modelTag] Release tag / cache subdirectory
 *   (default `models-v1` from the catalog).
 * @property {string} [modelBaseUrl] Download base URL override
 *   (default: catalog `download.baseUrl`); per-file URLs are
 *   `<baseUrl>/<file>`. `$CHELSEA_MODELS_BASE_URL` also honoured.
 * @property {string | object} [catalog] Catalog override for tests:
 *   a path to a catalog JSON file or a pre-parsed catalog object.
 * @property {boolean} [downloadModels] When false, never touch the
 *   network (an incomplete cache is an actionable error). Default
 *   true; `$CHELSEA_DOWNLOAD_MODELS=0` disables.
 * @property {boolean} [silent] Suppress terminal progress (the
 *   `onProgress` callback still fires). Default false;
 *   `$CHELSEA_MODELS_SILENT=1` forces silent.
 * @property {(info: ModelDownloadProgress) => void} [onProgress]
 *   Progress callback for every chunk and every completed file.
 * @property {unknown} [progressStream] Stream receiving the tqdm-like
 *   bar (default `process.stderr`); only written to when it is a TTY
 *   (or `forceProgress` is set) and not silent.
 * @property {boolean} [forceProgress] Write the bar even to
 *   non-TTY streams (tests). Default false.
 * @property {number} [downloadTimeoutMs] Socket inactivity timeout
 *   per request (default 120000).
 * @property {number} [lockTimeoutMs] Cross-process lock wait cap
 *   (default 15 minutes).
 */

/**
 * Absolute path of the bundled catalog shipped in this package.
 *
 * @returns {string} `<package>/models/catalog.json`.
 */
function defaultCatalogPath() {
	return path.join(__dirname, "..", "models", "catalog.json");
}

/**
 * Validate one catalog entry (defense against path traversal and
 * malformed pins in a shipped or overridden catalog).
 *
 * @param {unknown} entry Candidate entry.
 * @param {number} index Entry index (for error messages).
 * @returns {ModelCatalogEntry} The validated entry.
 * @throws {ChelseaError} INVALID_ARGUMENT on any malformed pin.
 */
function validateCatalogEntry(entry, index) {
	const where = `models catalog entry ${index}`;
	const e = /** @type {Record<string, unknown> | null} */ (
		entry && typeof entry === "object" ? entry : null
	);
	if (!e) throw invalidArg(`Invalid ${where}: entry must be an object`);
	const file = e.file;
	const bytes = e.bytes;
	const sha256 = e.sha256;
	if (
		typeof file !== "string" ||
		file.length === 0 ||
		file !== path.basename(file) ||
		file === "." ||
		file === ".." ||
		/[/\\]/.test(file)
	) {
		throw invalidArg(
			`Invalid ${where}: "file" must be a bare file name (got ${JSON.stringify(file)})`,
		);
	}
	if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0) {
		throw invalidArg(
			`Invalid ${where} (${file}): "bytes" must be a positive integer (got ${JSON.stringify(bytes)})`,
		);
	}
	if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
		throw invalidArg(
			`Invalid ${where} (${file}): "sha256" must be 64 lowercase hex characters`,
		);
	}
	return {
		id: typeof e.id === "string" && e.id ? e.id : file.replace(/\.onnx$/, ""),
		file,
		bytes,
		sha256,
	};
}

/**
 * Load + validate the model catalog (pinned names/sizes/digests and
 * the download location).
 *
 * @param {string | object} [catalogOrPath] Catalog path or object;
 *   defaults to the packaged `models/catalog.json`.
 * @returns {{ tag: string, baseUrl: string, models: ModelCatalogEntry[] }} Validated catalog.
 * @throws {ChelseaError} INTERNAL when the packaged catalog is
 *   missing/unreadable; INVALID_ARGUMENT on malformed content.
 */
function loadCatalog(catalogOrPath) {
	/** @type {unknown} */
	let raw;
	if (catalogOrPath === undefined || catalogOrPath === null) {
		const p = defaultCatalogPath();
		try {
			raw = JSON.parse(fs.readFileSync(p, "utf8"));
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Cannot read the packaged model catalog at ${p}: ${msg}. ` +
					"The chelsea-core installation appears incomplete; reinstall the package.",
				{ cause: e },
			);
		}
	} else if (typeof catalogOrPath === "string") {
		try {
			raw = JSON.parse(fs.readFileSync(catalogOrPath, "utf8"));
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Cannot read model catalog at ${catalogOrPath}: ${msg}`,
				{ cause: e },
			);
		}
	} else {
		raw = catalogOrPath;
	}
	const cat = /** @type {Record<string, unknown>} */ (
		/** @type {unknown} */ (raw)
	);
	if (!cat || typeof cat !== "object" || !Array.isArray(cat.models)) {
		throw invalidArg(
			'Invalid model catalog: expected an object with a "models" array (see models/catalog.json)',
		);
	}
	const download =
		cat.download && typeof cat.download === "object"
			? /** @type {Record<string, unknown>} */ (cat.download)
			: {};
	const tagRaw =
		typeof download.tag === "string" && download.tag
			? download.tag
			: DEFAULT_MODEL_TAG;
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tagRaw) || tagRaw.includes("..")) {
		throw invalidArg(
			`Invalid model download tag ${JSON.stringify(tagRaw)}: expected a plain release tag such as "models-v1"`,
		);
	}
	const baseUrlRaw =
		typeof download.baseUrl === "string" && download.baseUrl
			? download.baseUrl
			: `https://github.com/fox3000foxy/chelsea-core/releases/download/${tagRaw}`;
	const models = cat.models.map((entry, i) => validateCatalogEntry(entry, i));
	if (models.length === 0) {
		throw invalidArg('Invalid model catalog: "models" array is empty');
	}
	const seen = new Set();
	for (const m of models) {
		if (seen.has(m.file)) {
			throw invalidArg(
				`Invalid model catalog: duplicate file ${JSON.stringify(m.file)}`,
			);
		}
		seen.add(m.file);
	}
	return { tag: tagRaw, baseUrl: baseUrlRaw, models };
}

/**
 * Whether downloading is enabled (`options.downloadModels`, else
 * `$CHELSEA_DOWNLOAD_MODELS`, else true).
 *
 * @param {ModelDownloadOptions} [options] Caller options.
 * @returns {boolean} True when network download is permitted.
 */
function downloadEnabled(options = {}) {
	if (typeof options.downloadModels === "boolean")
		return options.downloadModels;
	const env = process.env.CHELSEA_DOWNLOAD_MODELS;
	if (env !== undefined) return !(env === "0" || env.toLowerCase() === "false");
	return true;
}

/**
 * Whether terminal progress is silenced (`options.silent`, else
 * `$CHELSEA_MODELS_SILENT`, else false).
 *
 * @param {ModelDownloadOptions} [options] Caller options.
 * @returns {boolean} True when terminal progress is suppressed.
 */
function isSilent(options = {}) {
	if (typeof options.silent === "boolean") return options.silent;
	const env = process.env.CHELSEA_MODELS_SILENT;
	return env !== undefined && env !== "0" && env.toLowerCase() !== "false";
}

/**
 * Per-user cache root for downloaded models.
 *
 * @param {ModelDownloadOptions} [options] Caller options.
 * @returns {string} Absolute cache root (`~/.cache/chelsea-core` by default).
 */
function getCacheRoot(options = {}) {
	if (typeof options.cacheDir === "string" && options.cacheDir.length > 0) {
		return path.resolve(options.cacheDir);
	}
	if (process.env.CHELSEA_CACHE_DIR) {
		return path.resolve(process.env.CHELSEA_CACHE_DIR);
	}
	if (process.env.XDG_CACHE_HOME) {
		return path.join(path.resolve(process.env.XDG_CACHE_HOME), "chelsea-core");
	}
	return path.join(os.homedir(), ".cache", "chelsea-core");
}

/**
 * Resolved download tag (option > catalog > default).
 *
 * @param {ModelDownloadOptions} options Caller options.
 * @param {{ tag: string }} catalog Loaded catalog.
 * @returns {string} Plain release tag used as cache subdirectory.
 */
function resolveTag(options, catalog) {
	const tag =
		typeof options.modelTag === "string" && options.modelTag
			? options.modelTag
			: catalog.tag || DEFAULT_MODEL_TAG;
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag) || tag.includes("..")) {
		throw invalidArg(
			`Invalid model tag ${JSON.stringify(tag)}: expected a plain release tag such as "models-v1"`,
		);
	}
	return tag;
}

/**
 * Resolved per-file download base URL (option > env > catalog).
 *
 * @param {ModelDownloadOptions} options Caller options.
 * @param {{ baseUrl: string }} catalog Loaded catalog.
 * @returns {string} Base URL without a trailing slash.
 */
function resolveBaseUrl(options, catalog) {
	const raw =
		(typeof options.modelBaseUrl === "string" && options.modelBaseUrl) ||
		process.env.CHELSEA_MODELS_BASE_URL ||
		catalog.baseUrl;
	return String(raw).replace(/\/+$/, "");
}

/**
 * Directory holding the cached models for this tag (pure path math;
 * creates nothing).
 *
 * @param {ModelDownloadOptions} [options] Caller options.
 * @returns {string} `<cacheRoot>/<tag>`.
 */
function getCachedModelsDir(options = {}) {
	const catalog = loadCatalog(options.catalog);
	return path.join(getCacheRoot(options), resolveTag(options, catalog));
}

/**
 * Stream-hash a file (bounded memory).
 *
 * @param {string} file Absolute file path.
 * @returns {Promise<{ bytes: number, sha256: string }>} Size + digest.
 */
function hashFile(file) {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("sha256");
		let bytes = 0;
		const stream = fs.createReadStream(file);
		stream.on("data", (chunk) => {
			bytes += chunk.length;
			hash.update(chunk);
		});
		stream.on("error", reject);
		stream.on("end", () => resolve({ bytes, sha256: hash.digest("hex") }));
	});
}

/**
 * Synchronously hash a file in bounded chunks (for the sync API's
 * corrupt-cache detection; 1 MiB buffer, never whole-file).
 *
 * @param {string} file Absolute file path.
 * @returns {{ bytes: number, sha256: string }} Size + digest.
 */
function hashFileSync(file) {
	const hash = crypto.createHash("sha256");
	const buf = Buffer.alloc(1024 * 1024);
	const fd = fs.openSync(file, "r");
	let bytes = 0;
	try {
		for (;;) {
			const n = fs.readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			bytes += n;
			hash.update(buf.subarray(0, n));
		}
	} finally {
		fs.closeSync(fd);
	}
	return { bytes, sha256: hash.digest("hex") };
}

/**
 * Verify one cached file against its pin asynchronously.
 *
 * @param {string} file Absolute file path.
 * @param {ModelCatalogEntry} entry Catalog pin.
 * @returns {Promise<{ ok: boolean, reason: string }>} Verdict + detail.
 */
async function verifyFile(file, entry) {
	let stat;
	try {
		stat = await fsp.stat(file);
	} catch {
		return { ok: false, reason: "missing" };
	}
	if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
	if (stat.size !== entry.bytes) {
		return {
			ok: false,
			reason: `size ${stat.size} != pinned ${entry.bytes}`,
		};
	}
	const { sha256 } = await hashFile(file);
	if (sha256 !== entry.sha256) {
		return { ok: false, reason: `sha256 ${sha256} != pinned ${entry.sha256}` };
	}
	return { ok: true, reason: "ok" };
}

/**
 * Verify one cached file against its pin synchronously.
 *
 * @param {string} file Absolute file path.
 * @param {ModelCatalogEntry} entry Catalog pin.
 * @returns {{ ok: boolean, reason: string }} Verdict + detail.
 */
function verifyFileSync(file, entry) {
	let stat;
	try {
		stat = fs.statSync(file);
	} catch {
		return { ok: false, reason: "missing" };
	}
	if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
	if (stat.size !== entry.bytes) {
		return {
			ok: false,
			reason: `size ${stat.size} != pinned ${entry.bytes}`,
		};
	}
	const { sha256 } = hashFileSync(file);
	if (sha256 !== entry.sha256) {
		return { ok: false, reason: `sha256 ${sha256} != pinned ${entry.sha256}` };
	}
	return { ok: true, reason: "ok" };
}

/**
 * Check a directory against every catalog pin (async).
 *
 * @param {string} dir Candidate models directory.
 * @param {ModelCatalogEntry[]} models Catalog pins.
 * @returns {Promise<{ complete: boolean, problems: Array<{ file: string, reason: string }> }>} Coverage report.
 */
async function checkModelsDir(dir, models) {
	/** @type {Array<{ file: string, reason: string }>} */
	const problems = [];
	for (const entry of models) {
		const verdict = await verifyFile(path.join(dir, entry.file), entry);
		if (!verdict.ok)
			problems.push({ file: entry.file, reason: verdict.reason });
	}
	return { complete: problems.length === 0, problems };
}

/**
 * Check a directory against every catalog pin (sync).
 *
 * @param {string} dir Candidate models directory.
 * @param {ModelCatalogEntry[]} models Catalog pins.
 * @returns {{ complete: boolean, problems: Array<{ file: string, reason: string }> }} Coverage report.
 */
function checkModelsDirSync(dir, models) {
	/** @type {Array<{ file: string, reason: string }>} */
	const problems = [];
	for (const entry of models) {
		const verdict = verifyFileSync(path.join(dir, entry.file), entry);
		if (!verdict.ok)
			problems.push({ file: entry.file, reason: verdict.reason });
	}
	return { complete: problems.length === 0, problems };
}

/**
 * Whether a directory holds every pinned file with the pinned size
 * (existence + size only, no hashing — the local development tree
 * fast path; downloads and cache reuse always hash-verify).
 *
 * @param {string} dir Candidate models directory.
 * @param {ModelCatalogEntry[]} models Catalog pins.
 * @returns {boolean} True when all sizes match.
 */
function hasPinnedSizes(dir, models) {
	for (const entry of models) {
		try {
			const stat = fs.statSync(path.join(dir, entry.file));
			if (!stat.isFile() || stat.size !== entry.bytes) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * tqdm-like terminal progress reporter. Writes a single updating
 * line to the configured stream only when streaming to a TTY (or
 * forced) and not silent; `onProgress` callbacks fire regardless.
 */
class ProgressReporter {
	/**
	 * @param {ModelDownloadOptions} options Caller options.
	 */
	constructor(options) {
		this.silent = isSilent(options);
		const stream =
			/** @type {{ isTTY?: boolean, write: (s: string) => unknown } | undefined} */ (
				options.progressStream
			) || process.stderr;
		this.stream = stream;
		this.enabled =
			!this.silent &&
			Boolean(stream) &&
			(Boolean(options.forceProgress) || Boolean(stream.isTTY));
		this.onProgress =
			typeof options.onProgress === "function" ? options.onProgress : null;
		this.lastWrite = 0;
		this.fileStart = Date.now();
	}

	/**
	 * Emit a progress event (callback always; terminal bar throttled).
	 *
	 * @param {ModelDownloadProgress} info Progress event.
	 * @returns {void}
	 */
	report(info) {
		if (this.onProgress) {
			try {
				this.onProgress(info);
			} catch {
				/* observer errors must not break downloads */
			}
		}
		if (!this.enabled || !this.stream) return;
		const now = Date.now();
		if (!info.done && now - this.lastWrite < 100) return;
		this.lastWrite = now;
		const barWidth = 24;
		const filled = Math.round((info.percent / 100) * barWidth);
		const bar =
			"=".repeat(filled) +
			(filled < barWidth ? ">" : "") +
			"-".repeat(Math.max(0, barWidth - filled - (filled < barWidth ? 1 : 0)));
		/** @type {(n: number) => string} */
		const mib = (n) => `${(n / (1024 * 1024)).toFixed(1)} MiB`;
		const rate =
			info.bytesPerSecond > 0 ? ` ${mib(info.bytesPerSecond)}/s` : "";
		if (info.done) {
			this.stream.write(
				`chelsea-core: ${info.file} [${bar}] 100% (${mib(info.totalBytes)})${rate} done\n`,
			);
		} else {
			this.stream.write(
				`\rchelsea-core: ${info.file} [${bar}] ${Math.floor(info.percent)}% ` +
					`(${mib(info.downloadedBytes)}/${mib(info.totalBytes)})${rate}   `,
			);
		}
	}
}

/**
 * Sleep helper for lock polling.
 *
 * @param {number} ms Milliseconds to wait.
 * @returns {Promise<void>} Resolves after the delay.
 */
function sleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Acquire the cross-process download lock for a cache directory.
 * The lock is a directory created with `mkdir` (atomic); waiters
 * poll until it disappears, the wait cap expires, or the lock is
 * stale enough to steal.
 *
 * @param {string} cacheRoot Cache root directory.
 * @param {string} tag Cache subdirectory / lock name.
 * @param {ModelDownloadOptions} options Caller options.
 * @returns {Promise<() => Promise<void>>} Releaser (idempotent).
 * @throws {ChelseaError} INTERNAL when the lock is not acquired in time.
 */
async function acquireLock(cacheRoot, tag, options) {
	const lockTimeoutMs =
		typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0
			? options.lockTimeoutMs
			: DEFAULT_LOCK_TIMEOUT_MS;
	const locksDir = path.join(cacheRoot, ".locks");
	await fsp.mkdir(locksDir, { recursive: true });
	const lockDir = path.join(locksDir, `${tag}.lock`);
	const ownerFile = path.join(lockDir, "owner.json");
	const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
	const deadline = Date.now() + lockTimeoutMs;
	for (;;) {
		try {
			await fsp.mkdir(lockDir);
			await fsp.writeFile(
				ownerFile,
				JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }),
			);
			let released = false;
			return async () => {
				if (released) return;
				released = true;
				try {
					const current = JSON.parse(await fsp.readFile(ownerFile, "utf8"));
					if (current && current.token === token) {
						await fsp.rm(lockDir, { recursive: true, force: true });
					}
				} catch {
					/* lock already gone or stolen: nothing to release */
				}
			};
		} catch (e) {
			const code = /** @type {{ code?: string }} */ (
				e && typeof e === "object" ? e : {}
			).code;
			if (code !== "EEXIST") throw e;
		}
		// Held by someone else: steal if abandoned, fail if out of time.
		try {
			const stat = await fsp.stat(lockDir);
			if (Date.now() - stat.mtimeMs > DEFAULT_STALE_LOCK_MS) {
				await fsp.rm(lockDir, { recursive: true, force: true });
				continue;
			}
		} catch {
			continue; // vanished between mkdir and stat: retry at once
		}
		if (Date.now() >= deadline) {
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Timed out after ${lockTimeoutMs} ms waiting for the model download lock at ${lockDir}. ` +
					"Another chelsea-core process may still be downloading the models; retry shortly, " +
					"or remove the lock directory if no downloader is running.",
			);
		}
		await sleep(200);
	}
}

/**
 * Actionable download-failure error (always names the file, URL,
 * cache directory, and the manual recovery paths).
 *
 * @param {string} file Bare file name.
 * @param {string} url Full download URL attempted.
 * @param {string} detail Failure detail.
 * @param {string} cacheRoot Cache root directory.
 * @param {string} [kind] Download kind label (default "model"; the
 *   native prebuild downloader passes "native prebuild archive").
 * @returns {ChelseaError} INTERNAL error with recovery hints.
 */
function downloadErrorBase(file, url, detail, cacheRoot, kind) {
	const label = kind || "model";
	const recovery =
		label === "model"
			? "Check your network connection/proxy, or download the file manually from the " +
				"GitHub release `models-v1` into the cache subdirectory, or pass an explicit " +
				"models directory you have the rights to use (options.models / $CHELSEA_MODELS)."
			: "Check your network connection/proxy, or download the file manually from the " +
				"GitHub release `native-v1` into the cache subdirectory, or pass an explicit " +
				"addon you built yourself (options.addon / $CHELSEA_ADDON).";
	return new ChelseaError(
		ChelseaErrorCode.INTERNAL,
		`Failed to download ${label} ${file} from ${url}: ${detail}. ` +
			`The ${label === "model" ? "models " : ""}cache is ${cacheRoot} (override with options.cacheDir or $CHELSEA_CACHE_DIR). ` +
			recovery,
	);
}

/**
 * Download one file (following redirects) to a temp path while
 * hashing, then verify size + SHA-256 against the pin.
 *
 * @param {string} url Initial URL.
 * @param {string} tmpPath Temp destination (same directory as final).
 * @param {ModelCatalogEntry} entry Catalog pin.
 * @param {{ reporter: ProgressReporter, timeoutMs: number, cacheRoot: string, kind?: string }} ctx Download context (`kind` labels errors; default "model").
 * @returns {Promise<void>} Resolves once the verified temp file is ready.
 * @throws {ChelseaError} INTERNAL with recovery hints on any failure.
 */
async function downloadToTemp(url, tmpPath, entry, ctx) {
	const { reporter, timeoutMs, cacheRoot, kind } = ctx;
	// Local shadow: every error site below picks up the caller's kind
	// label (models keep the historical wording, native archives get
	// native recovery hints) without touching the call sites.
	const downloadError = (
		/** @type {string} */ file,
		/** @type {string} */ errUrl,
		/** @type {string} */ detail,
		/** @type {string} */ cache,
	) => downloadErrorBase(file, errUrl, detail, cache, kind);
	const hash = crypto.createHash("sha256");
	let downloaded = 0;
	const startedAt = Date.now();
	let lastReport = 0;

	/**
	 * @param {string} currentUrl URL to GET.
	 * @param {number} redirectsLeft Redirect hops remaining.
	 * @returns {Promise<void>} Resolves on verified completion.
	 */
	const attempt = (currentUrl, redirectsLeft) =>
		new Promise((resolve, reject) => {
			let parsed;
			try {
				parsed = new URL(currentUrl);
			} catch {
				reject(
					downloadError(
						entry.file,
						currentUrl,
						"invalid download URL",
						cacheRoot,
					),
				);
				return;
			}
			const transport = parsed.protocol === "https:" ? https : http;
			if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
				reject(
					downloadError(
						entry.file,
						currentUrl,
						`unsupported protocol ${parsed.protocol}`,
						cacheRoot,
					),
				);
				return;
			}
			const req = transport.get(currentUrl, (res) => {
				const status = res.statusCode || 0;
				if (
					status === 301 ||
					status === 302 ||
					status === 303 ||
					status === 307 ||
					status === 308
				) {
					res.resume();
					const location = res.headers.location;
					if (!location || redirectsLeft <= 0) {
						reject(
							downloadError(
								entry.file,
								url,
								`redirect without a usable Location (HTTP ${status})`,
								cacheRoot,
							),
						);
						return;
					}
					attempt(
						new URL(location, currentUrl).toString(),
						redirectsLeft - 1,
					).then(resolve, reject);
					return;
				}
				if (status !== 200) {
					res.resume();
					reject(
						downloadError(
							entry.file,
							url,
							`HTTP ${status} ${(res.statusMessage || "").trim()}`.trim(),
							cacheRoot,
						),
					);
					return;
				}
				const out = fs.createWriteStream(tmpPath);
				res.on("data", (chunk) => {
					downloaded += chunk.length;
					hash.update(chunk);
					const now = Date.now();
					if (now - lastReport >= 100 || downloaded >= entry.bytes) {
						lastReport = now;
						const elapsed = Math.max(1, now - startedAt);
						reporter.report({
							file: entry.file,
							downloadedBytes: downloaded,
							totalBytes: entry.bytes,
							percent: Math.min(100, (downloaded / entry.bytes) * 100),
							bytesPerSecond: Math.round((downloaded / elapsed) * 1000),
							done: false,
						});
					}
				});
				res.pipe(out);
				out.on("error", (e) =>
					reject(
						downloadError(
							entry.file,
							url,
							`writing ${tmpPath} failed: ${e instanceof Error ? e.message : e}`,
							cacheRoot,
						),
					),
				);
				res.on("error", (e) =>
					reject(
						downloadError(
							entry.file,
							url,
							`connection failed mid-download: ${e instanceof Error ? e.message : e}`,
							cacheRoot,
						),
					),
				);
				out.on("finish", () => {
					if (downloaded !== entry.bytes) {
						reject(
							downloadError(
								entry.file,
								url,
								`size mismatch (downloaded ${downloaded} bytes, pinned ${entry.bytes})`,
								cacheRoot,
							),
						);
						return;
					}
					const sha256 = hash.digest("hex");
					if (sha256 !== entry.sha256) {
						reject(
							downloadError(
								entry.file,
								url,
								`sha256 mismatch (downloaded ${sha256}, pinned ${entry.sha256})`,
								cacheRoot,
							),
						);
						return;
					}
					resolve();
				});
			});
			req.setTimeout(timeoutMs, () => {
				req.destroy(
					downloadError(
						entry.file,
						url,
						`no data received for ${timeoutMs} ms (timeout)`,
						cacheRoot,
					),
				);
			});
			req.on("error", (e) => {
				if (e instanceof ChelseaError) {
					reject(e);
					return;
				}
				reject(
					downloadError(
						entry.file,
						url,
						e instanceof Error ? e.message : String(e),
						cacheRoot,
					),
				);
			});
		});

	await attempt(url, MAX_REDIRECTS);
	const elapsed = Math.max(1, Date.now() - startedAt);
	reporter.report({
		file: entry.file,
		downloadedBytes: downloaded,
		totalBytes: entry.bytes,
		percent: 100,
		bytesPerSecond: Math.round((downloaded / elapsed) * 1000),
		done: true,
	});
}

/** In-process dedupe: cache dir + base URL -> in-flight promise. */
/** @type {Map<string, Promise<string>>} */
const inflight = new Map();

/**
 * Ensure the pinned models are present and verified in the cache,
 * downloading any missing/corrupt files (async, in-process).
 *
 * @param {ModelDownloadOptions} [options] Download/cache options.
 * @returns {Promise<string>} Absolute cached models directory.
 * @throws {ChelseaError} INVALID_ARGUMENT on bad options; INTERNAL
 *   when downloading is disabled or any download/verification fails.
 */
async function ensureModelsDownloaded(options = {}) {
	const catalog = loadCatalog(options.catalog);
	const tag = resolveTag(options, catalog);
	const cacheRoot = getCacheRoot(options);
	const modelsDir = path.join(cacheRoot, tag);
	const baseUrl = resolveBaseUrl(options, catalog);
	const key = `${modelsDir}|${baseUrl}`;
	const existing = inflight.get(key);
	if (existing) return existing;
	const promise = (async () => {
		await fsp.mkdir(modelsDir, { recursive: true });
		const before = await checkModelsDir(modelsDir, catalog.models);
		if (before.complete) return modelsDir;
		if (!downloadEnabled(options)) {
			const detail = before.problems
				.map((p) => `${p.file} (${p.reason})`)
				.join(", ");
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Models are not available in the cache at ${modelsDir} (problems: ${detail}) ` +
					"and downloading is disabled (options.downloadModels=false / $CHELSEA_DOWNLOAD_MODELS=0). " +
					"Re-enable downloads, pre-seed the cache from the GitHub release `models-v1` " +
					`(${baseUrl}/<file>), or pass an explicit models directory you have the rights to use ` +
					"(options.models / $CHELSEA_MODELS).",
			);
		}
		const release = await acquireLock(cacheRoot, tag, options);
		try {
			// Another process may have completed the download while we waited.
			const recheck = await checkModelsDir(modelsDir, catalog.models);
			if (recheck.complete) return modelsDir;
			const reporter = new ProgressReporter(options);
			const timeoutMs =
				typeof options.downloadTimeoutMs === "number" &&
				options.downloadTimeoutMs > 0
					? options.downloadTimeoutMs
					: DEFAULT_DOWNLOAD_TIMEOUT_MS;
			for (const entry of catalog.models) {
				const verdict = await verifyFile(
					path.join(modelsDir, entry.file),
					entry,
				);
				if (verdict.ok) continue;
				const url = `${baseUrl}/${encodeURIComponent(entry.file)}`;
				const tmpPath = path.join(
					modelsDir,
					`${entry.file}.part-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
				);
				try {
					await downloadToTemp(url, tmpPath, entry, {
						reporter,
						timeoutMs,
						cacheRoot,
					});
					// Atomic publish: same-directory rename after verification.
					await fsp.rename(tmpPath, path.join(modelsDir, entry.file));
				} catch (e) {
					await fsp.rm(tmpPath, { force: true }).catch(() => {});
					throw e;
				}
			}
			const after = await checkModelsDir(modelsDir, catalog.models);
			if (!after.complete) {
				const detail = after.problems
					.map((p) => `${p.file} (${p.reason})`)
					.join(", ");
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Downloaded models in ${modelsDir} still fail verification (problems: ${detail}). ` +
						"Delete the cache directory and retry, or supply explicit models.",
				);
			}
			return modelsDir;
		} finally {
			await release();
		}
	})();
	inflight.set(key, promise);
	try {
		return await promise;
	} finally {
		inflight.delete(key);
	}
}

/**
 * Ensure the pinned models are present and verified in the cache
 * (synchronous). A warm cache resolves inline; a cold/corrupt cache
 * is filled by the bounded child downloader
 * (`lib/download-models.cjs`, wall-clock capped, progress inherited
 * on stderr unless silent).
 *
 * @param {ModelDownloadOptions} [options] Download/cache options.
 * @returns {string} Absolute cached models directory.
 * @throws {ChelseaError} INVALID_ARGUMENT on bad options; INTERNAL
 *   when downloading is disabled or the child downloader fails.
 */
function ensureModelsDownloadedSync(options = {}) {
	const catalog = loadCatalog(options.catalog);
	const tag = resolveTag(options, catalog);
	const cacheRoot = getCacheRoot(options);
	const modelsDir = path.join(cacheRoot, tag);
	const baseUrl = resolveBaseUrl(options, catalog);
	fs.mkdirSync(modelsDir, { recursive: true });
	const before = checkModelsDirSync(modelsDir, catalog.models);
	if (before.complete) return modelsDir;
	if (!downloadEnabled(options)) {
		const detail = before.problems
			.map((p) => `${p.file} (${p.reason})`)
			.join(", ");
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Models are not available in the cache at ${modelsDir} (problems: ${detail}) ` +
				"and downloading is disabled (options.downloadModels=false / $CHELSEA_DOWNLOAD_MODELS=0). " +
				"Re-enable downloads, pre-seed the cache from the GitHub release `models-v1` " +
				`(${baseUrl}/<file>), or pass an explicit models directory you have the rights to use ` +
				"(options.models / $CHELSEA_MODELS).",
		);
	}
	const silent = isSilent(options);
	const childTimeoutMs =
		typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0
			? Math.max(options.lockTimeoutMs, DEFAULT_CHILD_TIMEOUT_MS)
			: DEFAULT_CHILD_TIMEOUT_MS;
	const args = [
		path.join(__dirname, "download-models.cjs"),
		"--cache-dir",
		cacheRoot,
		"--tag",
		tag,
		"--base-url",
		baseUrl,
		"--timeout-ms",
		String(
			typeof options.downloadTimeoutMs === "number" &&
				options.downloadTimeoutMs > 0
				? options.downloadTimeoutMs
				: DEFAULT_DOWNLOAD_TIMEOUT_MS,
		),
		"--lock-timeout-ms",
		String(childTimeoutMs),
	];
	// Forward a catalog override to the child: a path directly, an
	// object via a short-lived temp file inside the cache root.
	/** @type {string | null} */
	let tmpCatalogPath = null;
	if (typeof options.catalog === "string") {
		args.push("--catalog", path.resolve(options.catalog));
	} else if (options.catalog && typeof options.catalog === "object") {
		tmpCatalogPath = path.join(
			cacheRoot,
			`.catalog-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`,
		);
		fs.writeFileSync(tmpCatalogPath, JSON.stringify(options.catalog));
		args.push("--catalog", tmpCatalogPath);
	}
	if (silent) args.push("--silent");
	const result = spawnSync(process.execPath, args, {
		encoding: "utf8",
		timeout: childTimeoutMs + 30000,
		maxBuffer: 1024 * 1024,
		env: {
			...process.env,
			CHELSEA_CACHE_DIR: cacheRoot,
			CHELSEA_MODELS_BASE_URL: baseUrl,
		},
		// Progress (when any) goes to our stderr via the child; the
		// child's stdout carries only the final JSON line.
		stdio: ["ignore", "pipe", "inherit"],
	});
	if (tmpCatalogPath) {
		try {
			fs.rmSync(tmpCatalogPath, { force: true });
		} catch {
			/* temp catalog cleanup is best-effort */
		}
	}
	if (result.error) {
		const killed =
			/** @type {{ code?: string }} */ (result.error).code === "ETIMEDOUT";
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			killed
				? `Model download timed out after ${childTimeoutMs} ms (models cache ${cacheRoot}). ` +
						"Check your network connection and retry, or supply explicit models via options.models / $CHELSEA_MODELS."
				: `Model downloader failed to start: ${result.error.message}. ` +
						"Retry, or supply explicit models via options.models / $CHELSEA_MODELS.",
			{ cause: result.error },
		);
	}
	if (result.status !== 0) {
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Model download failed (downloader exited with code ${result.status}); ` +
				`see the error above. The models cache is ${cacheRoot}; retry with a network connection, ` +
				"or supply explicit models via options.models / $CHELSEA_MODELS.",
		);
	}
	// The child hash-verified every file before its atomic rename;
	// re-check sizes here (full re-hash would just repeat that work).
	if (!hasPinnedSizes(modelsDir, catalog.models)) {
		// A racing/corrupting writer may have intervened: fall back to
		// the authoritative full verification to name the bad files.
		const after = checkModelsDirSync(modelsDir, catalog.models);
		const detail = after.problems
			.map((p) => `${p.file} (${p.reason})`)
			.join(", ");
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Downloaded models in ${modelsDir} fail verification (problems: ${detail}). ` +
				"Delete the cache directory and retry, or supply explicit models.",
		);
	}
	return modelsDir;
}

module.exports = {
	DEFAULT_MODEL_TAG,
	loadCatalog,
	downloadEnabled,
	isSilent,
	getCacheRoot,
	getCachedModelsDir,
	resolveTag,
	resolveBaseUrl,
	hashFile,
	hashFileSync,
	verifyFile,
	verifyFileSync,
	checkModelsDir,
	checkModelsDirSync,
	hasPinnedSizes,
	ensureModelsDownloaded,
	ensureModelsDownloadedSync,
	// Shared with lib/native.cjs (same cache, lock, and download
	// machinery for the pinned native prebuild archives).
	ProgressReporter,
	acquireLock,
	downloadToTemp,
	downloadError: downloadErrorBase,
};
