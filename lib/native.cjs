"use strict";

/**
 * First-use native prebuild download for chelsea-core (native-v1
 * distribution).
 *
 * The single universal npm tarball carries NO native binaries (no
 * platform npm packages, no install scripts, no compilation). It
 * ships `native/catalog.json` (pinned archive names, byte sizes, and
 * SHA-256 digests for the five desktop targets, plus per-file pins
 * for the extracted slot contents). On first use the pinned
 * `chelsea-native-<tag>.tar.gz` archive is fetched from the dedicated
 * GitHub release `native-v1` into the same per-user cache the models
 * use:
 *
 *   $CHELSEA_CACHE_DIR, else $XDG_CACHE_HOME/chelsea-core, else
 *   ~/.cache/chelsea-core        (then `native-v1/<tag>/`)
 *
 * Guarantees mirror `lib/models.cjs`:
 * - Offline reuse: a complete, size+SHA-256-verified cache slot is
 *   used with zero network access; corrupt entries are detected and
 *   re-downloaded.
 * - Integrity: the archive is streamed to a temporary file while
 *   hashing and is published only after its pinned size and SHA-256
 *   match; extraction then verifies every file against its pin.
 * - Safe extraction: only regular files with bare names that are in
 *   the catalog pin set for the host platform are accepted.
 *   Traversal (`../`, absolute, nested paths), symlinks, hardlinks,
 *   devices, pax/GNU extension headers, duplicate entries,
 *   unexpected files, missing files, and truncated archives all fail
 *   closed and leave no published slot behind.
 * - Atomicity/concurrency: extraction happens in a staging directory
 *   and is renamed into place under a cross-process lock (plus an
 *   in-process dedupe), exactly like the model download.
 * - Platform detection: `process.platform`/`process.arch` plus libc
 *   detection on Linux (glibc vs musl). Unsupported hosts (for
 *   example macOS x64, Linux musl, Windows ia32) fail with a clear
 *   error naming the supported tags, before any network access.
 *
 * Explicit addon overrides (`options.addon` / `$CHELSEA_ADDON`) and
 * staged development slots (`prebuilds/<tag>/` in a checkout) bypass
 * this module's download entirely; they are used exactly as given.
 * `resolveLocalAddonPath` is the local-only resolution used by the
 * synchronous `resolveAddonPath`; `ensureAddonPath` (async, for
 * `Chelsea.create`) and `ensureAddonPathSync` (child-process, for
 * `ChelseaSync`) add the first-use download step.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { ChelseaError, ChelseaErrorCode, invalidArg } = require("./errors.cjs");
const {
	ProgressReporter,
	acquireLock,
	checkModelsDir,
	checkModelsDirSync,
	downloadToTemp,
	getCacheRoot,
	isSilent,
} = require("./models.cjs");

/** Default GitHub release tag carrying the five pinned native archives. */
const DEFAULT_NATIVE_TAG = "native-v1";
/** Default socket-inactivity timeout per download request (ms). */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120000;
/** Default wall-clock cap for the synchronous child downloader (ms). */
const DEFAULT_CHILD_TIMEOUT_MS = 15 * 60 * 1000;
/** Per-file pins for one platform slot in `native/catalog.json`. */
const SLOT_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Release tags such as `native-v1` (plain, no traversal). */
const RELEASE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * One pinned file inside a platform slot.
 *
 * @typedef {object} NativeFilePin
 * @property {string} file Bare file name (e.g. "chelsea_node.node").
 * @property {number} bytes Exact expected byte size.
 * @property {string} sha256 Expected lowercase hex SHA-256 (64 chars).
 */

/**
 * One pinned platform archive from `native/catalog.json`.
 *
 * @typedef {object} NativePlatformPin
 * @property {string} tag Platform tag (e.g. "linux-x64-glibc").
 * @property {string} os Node `process.platform` value.
 * @property {string} cpu Node `process.arch` value.
 * @property {string | null} libc "glibc", "musl", or null off Linux.
 * @property {string} asset Archive bare file name.
 * @property {number} bytes Exact expected archive byte size.
 * @property {string} sha256 Expected lowercase hex SHA-256.
 * @property {NativeFilePin[]} files Per-file slot pins.
 */

/**
 * Options shared by the native ensure/resolve helpers.
 *
 * @typedef {object} NativeDownloadOptions
 * @property {string} [addon] Explicit addon override (wins over all).
 * @property {string} [cacheDir] Cache root override (shared with models).
 * @property {string} [nativeTag] Release tag (default `native-v1`).
 * @property {string} [nativeBaseUrl] Download base URL override
 *   (default: catalog `download.baseUrl`). `$CHELSEA_NATIVE_BASE_URL`
 *   also honoured.
 * @property {string | object} [nativeCatalog] Catalog override for
 *   tests: a path or a pre-parsed catalog object.
 * @property {boolean} [downloadNative] When false, never touch the
 *   network (an incomplete cache is an actionable error). Default
 *   true; `$CHELSEA_DOWNLOAD_NATIVE=0` disables.
 * @property {boolean} [silent] Suppress terminal progress.
 * @property {(info: object) => void} [onProgress] Progress callback.
 * @property {unknown} [progressStream] Progress stream override.
 * @property {boolean} [forceProgress] Write progress even to pipes.
 * @property {number} [downloadTimeoutMs] Socket inactivity timeout.
 * @property {number} [lockTimeoutMs] Cross-process lock wait cap.
 * @property {string} [nativePlatform] Platform override (tests).
 * @property {string} [nativeArch] Arch override (tests).
 * @property {string} [nativeLibc] Libc override (tests).
 * @property {string} [nativePlatformTag] Full platform tag override
 *   (internal: the synchronous child downloader passes the detected
 *   tag so it need not re-derive host overrides).
 */

/**
 * Absolute path of the bundled native catalog shipped in this package.
 *
 * @returns {string} `<package>/native/catalog.json`.
 */
function defaultNativeCatalogPath() {
	return path.join(__dirname, "..", "native", "catalog.json");
}

/**
 * Validate one bare file name from the catalog.
 *
 * @param {unknown} value Candidate value.
 * @param {string} where Error context.
 * @returns {string} The validated bare name.
 * @throws {ChelseaError} INVALID_ARGUMENT on any violation.
 */
function validBareName(value, where) {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value !== path.basename(value) ||
		value === "." ||
		value === ".." ||
		/[/\\]/.test(value) ||
		!SLOT_FILE_RE.test(value)
	) {
		throw invalidArg(
			`Invalid ${where}: expected a bare file name (got ${JSON.stringify(value)})`,
		);
	}
	return value;
}

/**
 * Validate one size+digest pin pair from the catalog.
 *
 * @param {Record<string, unknown>} e Candidate entry.
 * @param {string} where Error context.
 * @returns {{ bytes: number, sha256: string }} The validated pin.
 * @throws {ChelseaError} INVALID_ARGUMENT on any violation.
 */
function validPin(e, where) {
	const bytes = e.bytes;
	const sha256 = e.sha256;
	if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0) {
		throw invalidArg(
			`Invalid ${where}: "bytes" must be a positive integer (got ${JSON.stringify(bytes)})`,
		);
	}
	if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
		throw invalidArg(
			`Invalid ${where}: "sha256" must be 64 lowercase hex characters`,
		);
	}
	return { bytes, sha256 };
}

/**
 * Validate one platform entry from the native catalog.
 *
 * @param {string} tag Catalog key (platform tag).
 * @param {unknown} entry Candidate entry.
 * @returns {NativePlatformPin} The validated entry.
 * @throws {ChelseaError} INVALID_ARGUMENT on any violation.
 */
function validatePlatformEntry(tag, entry) {
	const where = `native catalog platform ${JSON.stringify(tag)}`;
	if (!/^[a-z0-9]+-[a-z0-9]+(-[a-z0-9]+)?$/.test(tag)) {
		throw invalidArg(
			`Invalid ${where}: platform tag must look like "linux-x64-glibc"`,
		);
	}
	const e = /** @type {Record<string, unknown> | null} */ (
		entry && typeof entry === "object" ? entry : null
	);
	if (!e) throw invalidArg(`Invalid ${where}: entry must be an object`);
	const os = validBareName(e.os, `${where} "os"`);
	const cpu = validBareName(e.cpu, `${where} "cpu"`);
	const libc = e.libc ?? null;
	if (libc !== null && libc !== "glibc" && libc !== "musl") {
		throw invalidArg(
			`Invalid ${where}: "libc" must be "glibc", "musl", or null`,
		);
	}
	const asset = validBareName(e.asset, `${where} "asset"`);
	if (!asset.endsWith(".tar.gz")) {
		throw invalidArg(
			`Invalid ${where}: "asset" must be a .tar.gz archive (got ${asset})`,
		);
	}
	const pin = validPin(e, where);
	if (!Array.isArray(e.files) || e.files.length === 0) {
		throw invalidArg(`Invalid ${where}: "files" must be a non-empty array`);
	}
	/** @type {NativeFilePin[]} */
	const files = [];
	const seen = new Set();
	for (let i = 0; i < e.files.length; i += 1) {
		const fe = /** @type {Record<string, unknown> | null} */ (
			e.files[i] && typeof e.files[i] === "object" ? e.files[i] : null
		);
		if (!fe) throw invalidArg(`Invalid ${where} file ${i}: must be an object`);
		const file = validBareName(fe.file, `${where} file ${i}`);
		if (seen.has(file)) {
			throw invalidArg(
				`Invalid ${where}: duplicate file ${JSON.stringify(file)}`,
			);
		}
		seen.add(file);
		files.push({ file, ...validPin(fe, `${where} file ${file}`) });
	}
	if (!seen.has("chelsea_node.node")) {
		throw invalidArg(
			`Invalid ${where}: "files" must include chelsea_node.node`,
		);
	}
	return { tag, os, cpu, libc, asset, ...pin, files };
}

/**
 * Load + validate the native catalog (pinned archives and slot files,
 * and the download location).
 *
 * @param {string | object} [catalogOrPath] Catalog path or object;
 *   defaults to the packaged `native/catalog.json`.
 * @returns {{ tag: string, baseUrl: string, platforms: Map<string, NativePlatformPin> }} Validated catalog.
 * @throws {ChelseaError} INTERNAL when the packaged catalog is
 *   missing/unreadable; INVALID_ARGUMENT on malformed content.
 */
function loadNativeCatalog(catalogOrPath) {
	/** @type {unknown} */
	let raw;
	if (catalogOrPath === undefined || catalogOrPath === null) {
		const p = defaultNativeCatalogPath();
		try {
			raw = JSON.parse(fs.readFileSync(p, "utf8"));
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Cannot read the packaged native catalog at ${p}: ${msg}. ` +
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
				`Cannot read native catalog at ${catalogOrPath}: ${msg}`,
				{ cause: e },
			);
		}
	} else {
		raw = catalogOrPath;
	}
	const cat = /** @type {Record<string, unknown>} */ (
		/** @type {unknown} */ (raw)
	);
	if (
		!cat ||
		typeof cat !== "object" ||
		!cat.platforms ||
		typeof cat.platforms !== "object" ||
		Array.isArray(cat.platforms)
	) {
		throw invalidArg(
			'Invalid native catalog: expected an object with a "platforms" object (see native/catalog.json)',
		);
	}
	const download =
		cat.download && typeof cat.download === "object"
			? /** @type {Record<string, unknown>} */ (cat.download)
			: {};
	const tagRaw =
		typeof download.tag === "string" && download.tag
			? download.tag
			: DEFAULT_NATIVE_TAG;
	if (!RELEASE_TAG_RE.test(tagRaw) || tagRaw.includes("..")) {
		throw invalidArg(
			`Invalid native download tag ${JSON.stringify(tagRaw)}: expected a plain release tag such as "native-v1"`,
		);
	}
	const baseUrlRaw =
		typeof download.baseUrl === "string" && download.baseUrl
			? download.baseUrl
			: `https://github.com/fox3000foxy/chelsea-core/releases/download/${tagRaw}`;
	/** @type {Map<string, NativePlatformPin>} */
	const platforms = new Map();
	for (const [tag, entry] of Object.entries(
		/** @type {Record<string, unknown>} */ (cat.platforms),
	)) {
		platforms.set(tag, validatePlatformEntry(tag, entry));
	}
	if (platforms.size === 0) {
		throw invalidArg('Invalid native catalog: "platforms" is empty');
	}
	return { tag: tagRaw, baseUrl: baseUrlRaw, platforms };
}

/**
 * Whether downloading the native prebuild is enabled
 * (`options.downloadNative`, else `$CHELSEA_DOWNLOAD_NATIVE`, else true).
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {boolean} True when network download is permitted.
 */
function downloadNativeEnabled(options = {}) {
	if (typeof options.downloadNative === "boolean")
		return options.downloadNative;
	const env = process.env.CHELSEA_DOWNLOAD_NATIVE;
	if (env !== undefined) return !(env === "0" || env.toLowerCase() === "false");
	return true;
}

/**
 * Whether terminal progress is silenced for native downloads.
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {boolean} True when terminal progress is suppressed.
 */
function nativeIsSilent(options = {}) {
	if (typeof options.silent === "boolean") return options.silent;
	const env = process.env.CHELSEA_NATIVE_SILENT;
	if (env !== undefined) return env !== "0" && env.toLowerCase() !== "false";
	return isSilent(options);
}

/**
 * Resolved release tag (option > catalog > default).
 *
 * @param {NativeDownloadOptions} options Caller options.
 * @param {{ tag: string }} catalog Loaded catalog.
 * @returns {string} Plain release tag used as cache subdirectory.
 */
function resolveNativeReleaseTag(options, catalog) {
	const tag =
		typeof options.nativeTag === "string" && options.nativeTag
			? options.nativeTag
			: catalog.tag || DEFAULT_NATIVE_TAG;
	if (!RELEASE_TAG_RE.test(tag) || tag.includes("..")) {
		throw invalidArg(
			`Invalid native tag ${JSON.stringify(tag)}: expected a plain release tag such as "native-v1"`,
		);
	}
	return tag;
}

/**
 * Resolved archive base URL (option > env > catalog).
 *
 * @param {NativeDownloadOptions} options Caller options.
 * @param {{ baseUrl: string }} catalog Loaded catalog.
 * @returns {string} Base URL without a trailing slash.
 */
function resolveNativeBaseUrl(options, catalog) {
	const raw =
		(typeof options.nativeBaseUrl === "string" && options.nativeBaseUrl) ||
		process.env.CHELSEA_NATIVE_BASE_URL ||
		catalog.baseUrl;
	return String(raw).replace(/\/+$/, "");
}

/**
 * Detect the host libc on Linux (override > Node report > filesystem
 * probe > glibc default). Off Linux the libc is null.
 *
 * @param {NativeDownloadOptions} options Caller options.
 * @returns {"glibc" | "musl" | null} Detected libc.
 */
function detectLibc(options) {
	if (typeof options.nativeLibc === "string" && options.nativeLibc)
		return /** @type {"glibc" | "musl"} */ (options.nativeLibc);
	if (process.platform !== "linux") return null;
	try {
		const report =
			typeof process.report?.getReport === "function"
				? process.report.getReport()
				: null;
		const header =
			/** @type {{ glibcVersionRuntime?: unknown } | undefined} */ (
				report && typeof report === "object" && "header" in report
					? /** @type {{ header?: { glibcVersionRuntime?: unknown } }} */ (
							report
						).header
					: undefined
			);
		if (header && typeof header.glibcVersionRuntime === "string") {
			return "glibc";
		}
	} catch {
		/* fall through to the filesystem probe */
	}
	try {
		for (const dir of ["/lib", "/lib64", "/usr/lib"]) {
			const names = fs.readdirSync(dir);
			if (names.some((n) => n.startsWith("libc.musl-"))) return "musl";
		}
		const osRelease = fs.readFileSync("/etc/os-release", "utf8");
		if (/^ID=alpine/m.test(osRelease)) return "musl";
	} catch {
		/* unreadable probes: default below */
	}
	return "glibc";
}

/**
 * Detect the host platform triple (overridable for tests).
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {{ platform: string, arch: string, libc: string | null }} Host triple.
 */
function detectNativeHost(options = {}) {
	const platform =
		typeof options.nativePlatform === "string" && options.nativePlatform
			? options.nativePlatform
			: process.platform;
	const arch =
		typeof options.nativeArch === "string" && options.nativeArch
			? options.nativeArch
			: process.arch;
	return { platform, arch, libc: detectLibc(options) };
}

/**
 * Unsupported-platform error (names the host and the supported tags).
 *
 * @param {string} tag Computed host tag.
 * @param {{ platform: string, arch: string, libc: string | null }} host Host triple.
 * @param {string[]} supported Supported platform tags.
 * @returns {ChelseaError} INTERNAL error with recovery hints.
 */
function unsupportedPlatformError(tag, host, supported) {
	const muslNote =
		host.libc === "musl"
			? " The host appears to use musl libc; chelsea-core ships glibc prebuilds only. "
			: " ";
	return new ChelseaError(
		ChelseaErrorCode.INTERNAL,
		`Unsupported platform for the chelsea-core native prebuild: ${tag} ` +
			`(platform=${host.platform}, arch=${host.arch}, libc=${host.libc ?? "n/a"}).` +
			muslNote +
			`Supported prebuilds: ${supported.join(", ")}. ` +
			"On an unsupported host, build the addon from source and pass its path via " +
			'options.addon or $CHELSEA_ADDON (see README.md, "Building from source"), ' +
			"or run on a supported platform.",
	);
}

/**
 * Detect the supported native platform tag for this host.
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @param {{ platforms: Map<string, NativePlatformPin> }} [catalog] Loaded catalog (loaded when omitted).
 * @returns {{ tag: string, platform: string, arch: string, libc: string | null, pin: NativePlatformPin }} Detected tag + pin.
 * @throws {ChelseaError} INTERNAL when the host tag has no prebuild.
 */
function detectNativeTag(options = {}, catalog) {
	const cat = catalog || loadNativeCatalog(options.nativeCatalog);
	if (
		typeof options.nativePlatformTag === "string" &&
		options.nativePlatformTag
	) {
		const pin = cat.platforms.get(options.nativePlatformTag);
		if (!pin) {
			const host = detectNativeHost(options);
			throw unsupportedPlatformError(
				options.nativePlatformTag,
				host,
				[...cat.platforms.keys()].sort(),
			);
		}
		return {
			tag: pin.tag,
			platform: pin.os,
			arch: pin.cpu,
			libc: pin.libc,
			pin,
		};
	}
	const host = detectNativeHost(options);
	const tag = host.libc
		? `${host.platform}-${host.arch}-${host.libc}`
		: `${host.platform}-${host.arch}`;
	const pin = cat.platforms.get(tag);
	if (!pin) {
		throw unsupportedPlatformError(tag, host, [...cat.platforms.keys()].sort());
	}
	return { tag, ...host, pin };
}

/**
 * Directory holding the cached native slot for the host platform
 * (pure path math; creates nothing). The download tag comes from the
 * catalog/options; the platform tag must already be detected.
 *
 * @param {NativeDownloadOptions} options Caller options.
 * @param {string} platformTag Detected platform tag.
 * @param {{ tag: string }} [catalog] Loaded catalog (loaded when omitted).
 * @returns {string} `<cacheRoot>/<releaseTag>/<platformTag>`.
 */
function getCachedNativeDir(options = {}, platformTag, catalog) {
	const cat = catalog || loadNativeCatalog(options.nativeCatalog);
	const releaseTag = resolveNativeReleaseTag(options, cat);
	return path.join(getCacheRoot(options), releaseTag, platformTag);
}

/**
 * Check a native slot directory against its per-file pins (async).
 *
 * @param {string} dir Candidate slot directory.
 * @param {NativePlatformPin} pin Platform pin.
 * @returns {Promise<{ complete: boolean, problems: Array<{ file: string, reason: string }> }>} Coverage report.
 */
async function checkNativeDir(dir, pin) {
	return checkModelsDir(
		dir,
		pin.files.map((f) => ({ id: f.file, ...f })),
	);
}

/**
 * Check a native slot directory against its per-file pins (sync).
 *
 * @param {string} dir Candidate slot directory.
 * @param {NativePlatformPin} pin Platform pin.
 * @returns {{ complete: boolean, problems: Array<{ file: string, reason: string }> }} Coverage report.
 */
function checkNativeDirSync(dir, pin) {
	return checkModelsDirSync(
		dir,
		pin.files.map((f) => ({ id: f.file, ...f })),
	);
}

/**
 * Pull reader over a byte stream (bounded look-ahead per entry).
 */
class ChunkReader {
	/**
	 * @param {AsyncIterable<Buffer>} stream Source stream.
	 */
	constructor(stream) {
		this.iterator = stream[Symbol.asyncIterator]();
		/** @type {Buffer} */
		this.buf = Buffer.alloc(0);
		this.eof = false;
	}

	/**
	 * Buffer at least `n` bytes unless the stream ends first.
	 *
	 * @param {number} n Bytes wanted.
	 * @returns {Promise<void>} Resolves when ready or at EOF.
	 */
	async fill(n) {
		while (this.buf.length < n && !this.eof) {
			const { value, done } = await this.iterator.next();
			if (done) {
				this.eof = true;
				break;
			}
			this.buf =
				this.buf.length === 0
					? Buffer.from(value)
					: Buffer.concat([this.buf, value]);
		}
	}

	/**
	 * Read up to `n` bytes (fewer only at EOF).
	 *
	 * @param {number} n Maximum bytes.
	 * @returns {Promise<Buffer>} Bytes read (possibly empty at EOF).
	 */
	async readUpTo(n) {
		await this.fill(1);
		const take = Math.min(n, this.buf.length);
		const out = this.buf.subarray(0, take);
		this.buf = this.buf.subarray(take);
		return Buffer.from(out);
	}

	/**
	 * Read exactly `n` bytes or throw on truncation.
	 *
	 * @param {number} n Bytes wanted.
	 * @param {string} what Context for the truncation error.
	 * @returns {Promise<Buffer>} Exactly `n` bytes.
	 */
	async readExact(n, what) {
		await this.fill(n);
		if (this.buf.length < n) {
			throw new ChelseaError(
				ChelseaErrorCode.INTERNAL,
				`Native archive is truncated while reading ${what} (wanted ${n} bytes, got ${this.buf.length})`,
			);
		}
		const out = Buffer.from(this.buf.subarray(0, n));
		this.buf = this.buf.subarray(n);
		return out;
	}
}

/**
 * Parse a tar numeric field (octal; base-256 is rejected).
 *
 * @param {Buffer} field Raw field bytes.
 * @param {string} what Context for errors.
 * @returns {number} Parsed value.
 */
function parseTarNumber(field, what) {
	if ((field[0] ?? 0) & 0x80) {
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Native archive uses an unsupported base-256 size in ${what}; refusing to extract`,
		);
	}
	const text = field.toString("utf8").replace(/\0.*$/s, "").trim();
	if (text === "") return 0;
	const value = Number.parseInt(text, 8);
	if (!Number.isFinite(value) || value < 0) {
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Native archive has an invalid size in ${what}: ${JSON.stringify(text)}`,
		);
	}
	return value;
}

/**
 * Read a NUL-terminated tar string field.
 *
 * @param {Buffer} field Raw field bytes.
 * @returns {string} Field text.
 */
function tarString(field) {
	const nul = field.indexOf(0);
	return field.subarray(0, nul < 0 ? field.length : nul).toString("utf8");
}

/**
 * Verify a tar header checksum.
 *
 * @param {Buffer} header 512-byte header block.
 * @returns {boolean} True when the stored checksum matches.
 */
function tarChecksumOk(header) {
	const stored = parseTarNumber(header.subarray(148, 156), "header checksum");
	let sum = 0;
	for (let i = 0; i < 512; i += 1) {
		sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
	}
	return sum === stored;
}

/**
 * Safely extract a pinned native archive into `destDir`.
 *
 * Only regular files whose names are bare file names present in the
 * platform pin set are accepted, and every extracted byte stream is
 * hash-verified against its pin while writing. Directory entries,
 * links, devices, pax/GNU extensions, traversal names, unexpected or
 * duplicate files, size mismatches, and truncated archives all fail
 * closed. The caller owns `destDir` cleanup on failure.
 *
 * @param {string} archivePath Downloaded `.tar.gz` archive.
 * @param {string} destDir Staging directory (must exist, be empty).
 * @param {NativePlatformPin} pin Platform pin (expected files).
 * @returns {Promise<void>} Resolves once every pinned file is extracted and verified.
 * @throws {ChelseaError} INTERNAL on any unsafe or invalid content.
 */
async function extractTarGzSafely(archivePath, destDir, pin) {
	const expected = new Map(pin.files.map((f) => [f.file, f]));
	const seen = new Set();
	const source = fs.createReadStream(archivePath);
	const gunzip = zlib.createGunzip();
	source.on("error", (e) => gunzip.destroy(e));
	source.pipe(gunzip);
	const reader = new ChunkReader(
		/** @type {AsyncIterable<Buffer>} */ (/** @type {unknown} */ (gunzip)),
	);
	try {
		for (;;) {
			await reader.fill(512);
			if (reader.buf.length === 0) break; // clean EOF at a block boundary
			const header = await reader.readExact(512, "a tar header");
			if (header.every((b) => b === 0)) break; // end-of-archive blocks
			if (!tarChecksumOk(header)) {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					"Native archive has a corrupt tar header (checksum mismatch); refusing to extract",
				);
			}
			const nameField = tarString(header.subarray(0, 100));
			const prefix = tarString(header.subarray(345, 500));
			const magic = tarString(header.subarray(257, 263));
			let name = nameField;
			if (prefix) {
				if (!magic.startsWith("ustar")) {
					throw new ChelseaError(
						ChelseaErrorCode.INTERNAL,
						`Native archive entry ${JSON.stringify(nameField)} uses a prefix without ustar magic; refusing to extract`,
					);
				}
				name = `${prefix}/${nameField}`;
			}
			const size = parseTarNumber(header.subarray(124, 136), `entry ${name}`);
			const type = String.fromCharCode(header[156] ?? 0);
			if (type !== "0" && type !== "\0") {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native archive entry ${JSON.stringify(name)} has unsupported type ${JSON.stringify(type)} (only regular files are allowed); refusing to extract`,
				);
			}
			if (
				name.length === 0 ||
				name !== path.basename(name) ||
				name.includes("/") ||
				name.includes("\\") ||
				name === "." ||
				name === ".."
			) {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native archive entry name ${JSON.stringify(name)} is not a bare file name (traversal or nested path); refusing to extract`,
				);
			}
			const filePin = expected.get(name);
			if (!filePin) {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native archive contains unexpected file ${JSON.stringify(name)} for platform ${pin.tag}; refusing to extract`,
				);
			}
			if (seen.has(name)) {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native archive contains duplicate file ${JSON.stringify(name)}; refusing to extract`,
				);
			}
			if (size !== filePin.bytes) {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native archive file ${name} declares ${size} bytes but the pin expects ${filePin.bytes} bytes; refusing to extract`,
				);
			}
			seen.add(name);
			const destPath = path.join(destDir, name);
			const hash = crypto.createHash("sha256");
			const out = fs.createWriteStream(destPath);
			try {
				let remaining = size;
				while (remaining > 0) {
					const chunk = await reader.readUpTo(Math.min(remaining, 65536));
					if (chunk.length === 0) {
						throw new ChelseaError(
							ChelseaErrorCode.INTERNAL,
							`Native archive is truncated inside file ${name}`,
						);
					}
					remaining -= chunk.length;
					hash.update(chunk);
					await new Promise((resolve, reject) => {
						out.write(chunk, (e) => (e ? reject(e) : resolve(undefined)));
					});
				}
			} finally {
				await new Promise((resolve) => {
					out.end(() => resolve(undefined));
				});
			}
			const digest = hash.digest("hex");
			if (digest !== filePin.sha256) {
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Native archive file ${name} sha256 ${digest} does not match the pinned ${filePin.sha256}; refusing to extract`,
				);
			}
			const padding = (512 - (size % 512)) % 512;
			if (padding > 0) {
				await reader.readExact(padding, `padding after ${name}`);
			}
		}
	} catch (e) {
		source.destroy();
		gunzip.destroy();
		if (e instanceof ChelseaError) throw e;
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Failed to extract the native archive ${path.basename(archivePath)}: ${e instanceof Error ? e.message : e}`,
			{ cause: e },
		);
	}
	const missing = [...expected.keys()].filter((f) => !seen.has(f));
	if (missing.length > 0) {
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Native archive is missing pinned file(s) ${missing.join(", ")} for platform ${pin.tag}; refusing to use it`,
		);
	}
}

/** In-process dedupe: cache slot + base URL -> in-flight promise. */
/** @type {Map<string, Promise<string>>} */
const inflight = new Map();

/**
 * Actionable native-download failure when downloads are disabled.
 *
 * @param {string} slotDir Slot directory.
 * @param {string} detail Verification problems detail.
 * @param {string} baseUrl Archive base URL.
 * @returns {ChelseaError} INTERNAL error with recovery hints.
 */
function nativeDisabledError(slotDir, detail, baseUrl) {
	return new ChelseaError(
		ChelseaErrorCode.INTERNAL,
		`The native prebuild is not available in the cache at ${slotDir} (problems: ${detail}) ` +
			"and downloading is disabled (options.downloadNative=false / $CHELSEA_DOWNLOAD_NATIVE=0). " +
			"Re-enable downloads, pre-seed the cache from the GitHub release `native-v1` " +
			`(${baseUrl}/<asset>), or pass an explicit addon you built yourself (options.addon / $CHELSEA_ADDON).`,
	);
}

/**
 * Ensure the pinned native prebuild for this host is present and
 * verified in the cache, downloading and safely extracting it on
 * first use (async, in-process). Returns the slot directory.
 *
 * @param {NativeDownloadOptions} [options] Download/cache options.
 * @returns {Promise<string>} Absolute cached slot directory.
 * @throws {ChelseaError} INTERNAL when the platform is unsupported,
 *   downloading is disabled, or any download/verification fails.
 */
async function ensureNativeDownloaded(options = {}) {
	const catalog = loadNativeCatalog(options.nativeCatalog);
	const detected = detectNativeTag(options, catalog);
	const pin = detected.pin;
	const releaseTag = resolveNativeReleaseTag(options, catalog);
	const cacheRoot = getCacheRoot(options);
	const slotDir = path.join(cacheRoot, releaseTag, detected.tag);
	const baseUrl = resolveNativeBaseUrl(options, catalog);
	const key = `${slotDir}|${baseUrl}`;
	const existing = inflight.get(key);
	if (existing) return existing;
	const promise = (async () => {
		await fsp.mkdir(path.dirname(slotDir), { recursive: true });
		const before = await checkNativeDir(slotDir, pin);
		if (before.complete) return slotDir;
		if (!downloadNativeEnabled(options)) {
			const detail = before.problems
				.map((p) => `${p.file} (${p.reason})`)
				.join(", ");
			throw nativeDisabledError(slotDir, detail, baseUrl);
		}
		const release = await acquireLock(
			cacheRoot,
			`${releaseTag}-${detected.tag}`,
			options,
		);
		/** @type {string | null} */
		let archiveTmp = null;
		/** @type {string | null} */
		let stagingDir = null;
		try {
			const recheck = await checkNativeDir(slotDir, pin);
			if (recheck.complete) return slotDir;
			const reporter = new ProgressReporter({
				...options,
				silent: nativeIsSilent(options),
			});
			const timeoutMs =
				typeof options.downloadTimeoutMs === "number" &&
				options.downloadTimeoutMs > 0
					? options.downloadTimeoutMs
					: DEFAULT_DOWNLOAD_TIMEOUT_MS;
			archiveTmp = path.join(
				path.dirname(slotDir),
				`${pin.asset}.part-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
			);
			const url = `${baseUrl}/${encodeURIComponent(pin.asset)}`;
			await downloadToTemp(
				url,
				archiveTmp,
				{
					id: pin.asset,
					file: pin.asset,
					bytes: pin.bytes,
					sha256: pin.sha256,
				},
				{ reporter, timeoutMs, cacheRoot, kind: "native prebuild archive" },
			);
			stagingDir = `${slotDir}.extract-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
			await fsp.mkdir(stagingDir, { recursive: true });
			await extractTarGzSafely(archiveTmp, stagingDir, pin);
			const extracted = await checkNativeDir(stagingDir, pin);
			if (!extracted.complete) {
				const detail = extracted.problems
					.map((p) => `${p.file} (${p.reason})`)
					.join(", ");
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Extracted native prebuild in ${stagingDir} fails verification (problems: ${detail}); refusing to publish it. ` +
						"Delete the cache directory and retry, or supply an explicit addon.",
				);
			}
			// Atomic publish under the lock: replace any corrupt slot
			// with the verified staging tree in one rename.
			await fsp.rm(slotDir, { recursive: true, force: true });
			await fsp.rename(stagingDir, slotDir);
			stagingDir = null;
			const after = await checkNativeDir(slotDir, pin);
			if (!after.complete) {
				const detail = after.problems
					.map((p) => `${p.file} (${p.reason})`)
					.join(", ");
				throw new ChelseaError(
					ChelseaErrorCode.INTERNAL,
					`Downloaded native prebuild in ${slotDir} still fails verification (problems: ${detail}). ` +
						"Delete the cache directory and retry, or supply an explicit addon.",
				);
			}
			return slotDir;
		} finally {
			if (archiveTmp) await fsp.rm(archiveTmp, { force: true }).catch(() => {});
			if (stagingDir)
				await fsp
					.rm(stagingDir, { recursive: true, force: true })
					.catch(() => {});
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
 * Ensure the pinned native prebuild for this host is present and
 * verified in the cache (synchronous). A warm cache resolves inline;
 * a cold/corrupt cache is filled by the bounded child downloader
 * (`lib/download-native.cjs`).
 *
 * @param {NativeDownloadOptions} [options] Download/cache options.
 * @returns {string} Absolute cached slot directory.
 * @throws {ChelseaError} INTERNAL when the platform is unsupported,
 *   downloading is disabled, or the child downloader fails.
 */
function ensureNativeDownloadedSync(options = {}) {
	const catalog = loadNativeCatalog(options.nativeCatalog);
	const detected = detectNativeTag(options, catalog);
	const pin = detected.pin;
	const releaseTag = resolveNativeReleaseTag(options, catalog);
	const cacheRoot = getCacheRoot(options);
	const slotDir = path.join(cacheRoot, releaseTag, detected.tag);
	const baseUrl = resolveNativeBaseUrl(options, catalog);
	fs.mkdirSync(path.dirname(slotDir), { recursive: true });
	const before = checkNativeDirSync(slotDir, pin);
	if (before.complete) return slotDir;
	if (!downloadNativeEnabled(options)) {
		const detail = before.problems
			.map((p) => `${p.file} (${p.reason})`)
			.join(", ");
		throw nativeDisabledError(slotDir, detail, baseUrl);
	}
	const childTimeoutMs =
		typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0
			? Math.max(options.lockTimeoutMs, DEFAULT_CHILD_TIMEOUT_MS)
			: DEFAULT_CHILD_TIMEOUT_MS;
	const args = [
		path.join(__dirname, "download-native.cjs"),
		"--cache-dir",
		cacheRoot,
		"--tag",
		releaseTag,
		"--base-url",
		baseUrl,
		"--platform-tag",
		detected.tag,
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
	/** @type {string | null} */
	let tmpCatalogPath = null;
	if (typeof options.nativeCatalog === "string") {
		args.push("--catalog", path.resolve(options.nativeCatalog));
	} else if (
		options.nativeCatalog &&
		typeof options.nativeCatalog === "object"
	) {
		tmpCatalogPath = path.join(
			cacheRoot,
			`.native-catalog-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`,
		);
		fs.writeFileSync(tmpCatalogPath, JSON.stringify(options.nativeCatalog));
		args.push("--catalog", tmpCatalogPath);
	}
	if (nativeIsSilent(options)) args.push("--silent");
	const result = spawnSync(process.execPath, args, {
		encoding: "utf8",
		timeout: childTimeoutMs + 30000,
		maxBuffer: 1024 * 1024,
		env: {
			...process.env,
			CHELSEA_CACHE_DIR: cacheRoot,
			CHELSEA_NATIVE_BASE_URL: baseUrl,
		},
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
				? `Native prebuild download timed out after ${childTimeoutMs} ms (cache ${cacheRoot}). ` +
						"Check your network connection and retry, or supply an explicit addon via options.addon / $CHELSEA_ADDON."
				: `Native prebuild downloader failed to start: ${result.error.message}. ` +
						"Retry, or supply an explicit addon via options.addon / $CHELSEA_ADDON.",
			{ cause: result.error },
		);
	}
	if (result.status !== 0) {
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Native prebuild download failed (downloader exited with code ${result.status}); ` +
				`see the error above. The cache is ${cacheRoot}; retry with a network connection, ` +
				"or supply an explicit addon via options.addon / $CHELSEA_ADDON.",
		);
	}
	if (!checkNativeDirSync(slotDir, pin).complete) {
		const after = checkNativeDirSync(slotDir, pin);
		const detail = after.problems
			.map((p) => `${p.file} (${p.reason})`)
			.join(", ");
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Downloaded native prebuild in ${slotDir} fails verification (problems: ${detail}). ` +
				"Delete the cache directory and retry, or supply an explicit addon.",
		);
	}
	return slotDir;
}

/**
 * Candidate local slot paths for the host (development checkouts).
 * The verified cache slot is handled separately (hash-checked).
 *
 * @param {NativeDownloadOptions} options Caller options.
 * @returns {string[]} Candidate addon paths in priority order.
 */
function localSlotCandidates(options) {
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
	const host = detectNativeHost(options);
	const platArch = `${host.platform}-${host.arch}`;
	// Detected tag only when supported; unsupported hosts still get the
	// historical generic slots below (a developer may have staged one).
	try {
		const detected = detectNativeTag(options);
		push(path.join(prebuilds, detected.tag, "chelsea_node.node"));
	} catch {
		/* unsupported: generic slots below remain */
	}
	if (host.platform === "linux") {
		push(path.join(prebuilds, `${platArch}-glibc`, "chelsea_node.node"));
		push(path.join(prebuilds, `${platArch}-musl`, "chelsea_node.node"));
	}
	push(path.join(prebuilds, platArch, "chelsea_node.node"));
	push(path.join(prebuilds, "chelsea_node.node"));
	push(path.join(__dirname, "..", "build", "Release", "chelsea_node.node"));
	push(path.join(__dirname, "..", "chelsea_node.node"));
	return tried;
}

/**
 * Resolve the explicit addon override, if any.
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {string | null} The override path, `$CHELSEA_ADDON`, or null.
 */
function explicitAddonOverride(options = {}) {
	if (typeof options.addon === "string" && options.addon) return options.addon;
	return process.env.CHELSEA_ADDON || null;
}

/**
 * Resolve the addon path locally (no network): explicit override,
 * then a complete verified cache slot, then development slots.
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {string} Absolute path of an existing addon binary.
 * @throws {ChelseaError} INTERNAL when no candidate exists. The
 *   message lists every tried path and, for unsupported hosts, the
 *   supported tags; `Chelsea.create`/`ChelseaSync` additionally
 *   download the pinned prebuild on first use.
 */
function resolveLocalAddonPath(options = {}) {
	const explicit = explicitAddonOverride(options);
	if (explicit) {
		const abs = path.resolve(explicit);
		if (fs.existsSync(abs)) return abs;
		throw new ChelseaError(
			ChelseaErrorCode.INTERNAL,
			`Cannot find chelsea_node.node at ${abs} (explicit override / CHELSEA_ADDON). ` +
				'Build it from source (README.md, "Building from source") or unset the override.',
		);
	}
	/** @type {string[]} */
	const tried = [];
	/** @type {string | null} */
	let unsupportedDetail = null;
	try {
		const catalog = loadNativeCatalog(options.nativeCatalog);
		const detected = detectNativeTag(options, catalog);
		const slotDir = getCachedNativeDir(options, detected.tag, catalog);
		const cachedAddon = path.join(slotDir, "chelsea_node.node");
		tried.push(cachedAddon);
		if (checkNativeDirSync(slotDir, detected.pin).complete) return cachedAddon;
	} catch (e) {
		if (
			e instanceof ChelseaError &&
			/Unsupported platform for the chelsea-core native prebuild/.test(
				e.message,
			)
		) {
			unsupportedDetail = e.message;
		} else if (e instanceof ChelseaError) {
			// A broken catalog is a real error, not a missing addon.
			throw e;
		}
	}
	for (const cand of localSlotCandidates(options)) {
		tried.push(cand);
		if (fs.existsSync(cand)) return cand;
	}
	const supported = (() => {
		try {
			return [...loadNativeCatalog(options.nativeCatalog).platforms.keys()]
				.sort()
				.join(", ");
		} catch {
			return "unknown";
		}
	})();
	throw new ChelseaError(
		ChelseaErrorCode.INTERNAL,
		(unsupportedDetail ? `${unsupportedDetail} ` : "") +
			`Cannot find chelsea_node.node. Tried: ${tried.join(", ")}. ` +
			"Chelsea.create() and new ChelseaSync() download the pinned native " +
			`prebuild (${supported}) from the GitHub release on first use into the ` +
			"per-user cache; this local lookup (resolveAddonPath/getEmbeddingDim) " +
			"never touches the network. Or set CHELSEA_ADDON / options.addon to a " +
			'built chelsea_node.node, or build from source (README.md, "Building from source").',
	);
}

/**
 * Resolve the addon with first-use download (async).
 * Explicit override and development slots win without network; a
 * verified cache slot wins offline; otherwise the pinned archive is
 * downloaded, verified, safely extracted, and atomically published.
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {Promise<string>} Absolute addon path.
 * @throws {ChelseaError} INTERNAL on unsupported hosts or download failure.
 */
async function ensureAddonPath(options = {}) {
	try {
		return resolveLocalAddonPath(options);
	} catch (e) {
		if (
			explicitAddonOverride(options) ||
			!(e instanceof ChelseaError) ||
			/Cannot find chelsea_node\.node at/.test(e.message)
		) {
			throw e;
		}
	}
	const slotDir = await ensureNativeDownloaded(options);
	return path.join(slotDir, "chelsea_node.node");
}

/**
 * Synchronous form of {@link ensureAddonPath} (child downloader).
 *
 * @param {NativeDownloadOptions} [options] Caller options.
 * @returns {string} Absolute addon path.
 * @throws {ChelseaError} INTERNAL on unsupported hosts or download failure.
 */
function ensureAddonPathSync(options = {}) {
	try {
		return resolveLocalAddonPath(options);
	} catch (e) {
		if (
			explicitAddonOverride(options) ||
			!(e instanceof ChelseaError) ||
			/Cannot find chelsea_node\.node at/.test(e.message)
		) {
			throw e;
		}
	}
	const slotDir = ensureNativeDownloadedSync(options);
	return path.join(slotDir, "chelsea_node.node");
}

module.exports = {
	DEFAULT_NATIVE_TAG,
	loadNativeCatalog,
	detectNativeHost,
	detectNativeTag,
	getCachedNativeDir,
	checkNativeDir,
	checkNativeDirSync,
	ensureNativeDownloaded,
	ensureNativeDownloadedSync,
	extractTarGzSafely,
	resolveLocalAddonPath,
	ensureAddonPath,
	ensureAddonPathSync,
	downloadNativeEnabled,
	nativeIsSilent,
};
