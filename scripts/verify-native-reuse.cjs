"use strict";

/**
 * Verified reuse of a successful native-distribution run for a later
 * packaging-only release commit (chelsea-core 0.1.1).
 *
 * The five desktop prebuilds were built and audited by run 50512867211
 * at commit cafbd227ca6ea5c0f5a02bab14fd46135e5b1b1d. The release
 * commit that follows it only consolidates the template MIT notice
 * into THIRD_PARTY_NOTICES.md and changes release tooling. Rebuilding
 * all five native targets for such a commit would waste CI and is
 * explicitly not wanted for this release. This script is the
 * fail-closed gate that makes reuse safe instead of assumed:
 *
 *   1. the source run is selected explicitly by run ID (never picked
 *      as "latest success"), and `gh` must report that exact run as
 *      a completed success of .github/workflows/native-distribution.yml
 *      whose head_sha matches the source SHA;
 *   2. the source SHA must be the release SHA or an ancestor of it;
 *   3. every file changed between source and release must be in the
 *      exact allowlist below for this release (native trees,
 *      python/ and staging scripts are not listed);
 *   4. a fingerprint over the actual native build inputs must be
 *      identical at source and release. The fingerprint covers blob
 *      IDs under engine/ and python/, models/, .gitattributes, the
 *      fetch/stage/audit scripts, and the build-relevant parts of
 *      the native-distribution workflow (its top-level env block and
 *      its jobs.native definition with job-level needs/if lines
 *      removed, so trigger-path and guard edits alone do not change
 *      it). The JavaScript loader under lib/** is deliberately NOT
 *      a fingerprint input: it only resolves, downloads, verifies,
 *      and extracts the already-built prebuild at runtime, so a
 *      loader change cannot alter what the native jobs compile or
 *      stage. That is what lets the universal-package loader migrate
 *      without weakening the fingerprint over every input that can
 *      change a compiled binary;
 *   5. the release package.json must satisfy the universal-package
 *      contract (MIT, no os/cpu/libc, no optionalDependencies, ships
 *      native/catalog.json, no prebuilds/) and the five deleted
 *      platform package templates must stay deleted.
 *
 * Any mismatch fails closed: callers must then dispatch a fresh
 * native-distribution run at the release commit instead of reusing
 * artifacts. The publish workflow (.github/workflows/publish.yml)
 * and scripts/publish-package.sh both call this script, and the
 * publish workflow records source and release SHAs plus this
 * fingerprint in the assembled release manifest.
 *
 * Modes:
 *   node scripts/verify-native-reuse.cjs --source-run-id ID
 *       [--source-sha SHA] [--release-sha SHA] [--repo owner/repo]
 *       [--skip-gh]   (skip-gh is for offline tests only, never CI)
 *   node scripts/verify-native-reuse.cjs --native-changes BEFORE AFTER
 *       (prints should_run=true/false; used by the native guard job)
 */

const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const NATIVE_WORKFLOW = ".github/workflows/native-distribution.yml";

/**
 * Exact files allowed to differ between the source commit of a reused
 * run and the release commit. This is the LICENSE-MIT consolidation
 * set, the reuse tooling, and the universal-package migration (the
 * JavaScript loader/download/extraction code and the removal of the
 * platform npm packages). Adding a native build input here does not
 * make it reusable on its own: the fingerprint check below still
 * fails if the file content that reaches the compiler or staging
 * step changed.
 */
const REUSE_ALLOWLIST = new Set([
	".github/ISSUE_TEMPLATE/bug_report.yml",
	".github/ISSUE_TEMPLATE/feature_request.yml",
	".github/dependabot.yml",
	".github/workflows/native-distribution.yml",
	".github/workflows/publish.yml",
	".github/workflows/test-battery.yml",
	".gitignore",
	"CODE_OF_CONDUCT.md",
	"CONTRIBUTING.md",
	"CREDITS.md",
	"LICENSE-MIT",
	"README.md",
	"ROADMAP.md",
	"SECURITY.md",
	"THIRD_PARTY_NOTICES.md",
	"docs/distribution.md",
	"docs/release-models.md",
	"eslint.config.ts",
	"index.d.ts",
	"lib/download-native.cjs",
	"lib/index.cjs",
	"lib/models.cjs",
	"lib/native.cjs",
	"native/catalog.json",
	"package.json",
	"platforms/chelsea-core-darwin-arm64/README.md",
	"platforms/chelsea-core-darwin-arm64/index.cjs",
	"platforms/chelsea-core-darwin-arm64/package.json",
	"platforms/chelsea-core-linux-arm64-glibc/README.md",
	"platforms/chelsea-core-linux-arm64-glibc/index.cjs",
	"platforms/chelsea-core-linux-arm64-glibc/package.json",
	"platforms/chelsea-core-linux-x64-glibc/README.md",
	"platforms/chelsea-core-linux-x64-glibc/index.cjs",
	"platforms/chelsea-core-linux-x64-glibc/package.json",
	"platforms/chelsea-core-win32-arm64/README.md",
	"platforms/chelsea-core-win32-arm64/index.cjs",
	"platforms/chelsea-core-win32-arm64/package.json",
	"platforms/chelsea-core-win32-x64/README.md",
	"platforms/chelsea-core-win32-x64/index.cjs",
	"platforms/chelsea-core-win32-x64/package.json",
	"scripts/assemble-release.cjs",
	"scripts/build-native-assets.cjs",
	"scripts/pack-smoke.cjs",
	"scripts/prepack-audit.cjs",
	"scripts/publish-package.sh",
	"scripts/verify-native-reuse.cjs",
	"test/loading.test.cjs",
	"test/model-download.test.cjs",
	"test/native-download.test.cjs",
	"test/native-reuse.test.cjs",
]);

/**
 * Paths whose blob IDs feed the native fingerprint, in addition to
 * the build-relevant native-distribution workflow segment. These are
 * ONLY the inputs that can change a compiled binary or a staged
 * prebuild slot. The JavaScript loader under lib/** and the shipped
 * native/catalog.json are distribution metadata: they resolve and
 * verify the staged bytes at runtime but never reach the compiler
 * or the staging step, so they stay out of the fingerprint (and out
 * of the allowlist's native protection). Every path that feeds
 * cmake, fetch-deps, stage-prebuild, or the artifact/model/wheel
 * audits remains fingerprinted exactly as before.
 */
const NATIVE_INPUT_PATHS = [
	"engine",
	"python",
	"scripts/fetch-deps.sh",
	"scripts/stage-prebuild.sh",
	"scripts/audit-artifacts.cjs",
	"scripts/audit-models.cjs",
	"scripts/fetch-models.sh",
	"scripts/audit-wheel.py",
	".gitattributes",
	"models/catalog.json",
	"models/LICENSES.md",
	"models/SHA256SUMS",
];

const PACKAGING_JSON_FILES = ["package.json"];

/**
 * Platform npm package templates deleted by the universal-package
 * migration. They must not exist at the release commit.
 */
const PLATFORM_PACKAGE_FILES = [
	"platforms/chelsea-core-darwin-arm64/package.json",
	"platforms/chelsea-core-linux-arm64-glibc/package.json",
	"platforms/chelsea-core-linux-x64-glibc/package.json",
	"platforms/chelsea-core-win32-arm64/package.json",
	"platforms/chelsea-core-win32-x64/package.json",
];

const NATIVE_EXACT_PATHS = new Set([
	"scripts/fetch-deps.sh",
	"scripts/stage-prebuild.sh",
	"scripts/audit-artifacts.cjs",
	"scripts/audit-models.cjs",
	"scripts/fetch-models.sh",
	"scripts/audit-wheel.py",
	".gitattributes",
	"models/catalog.json",
	"models/LICENSES.md",
	"models/SHA256SUMS",
]);

/**
 * @param {string} cwd Working directory for git.
 * @param {string[]} args Git arguments.
 * @returns {string} Trimmed stdout.
 */
function gitText(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * @param {string} cwd Working directory for git.
 * @param {string} text File content.
 * @returns {string} Lowercase hex SHA-256.
 */
function sha256Text(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * Resolve a revision to a full commit SHA or throw.
 *
 * @param {string} cwd Working directory for git.
 * @param {string} rev Revision to resolve.
 * @returns {string} Full commit SHA.
 */
function resolveSha(cwd, rev) {
	try {
		return gitText(cwd, ["rev-parse", "--verify", `${rev}^{commit}`]);
	} catch {
		throw new Error(`cannot resolve git revision: ${rev}`);
	}
}

/**
 * List files changed between two commits.
 *
 * @param {string} cwd Working directory for git.
 * @param {string} from Older commit.
 * @param {string} to Newer commit.
 * @returns {string[]} Changed paths.
 */
function listChangedFiles(cwd, from, to) {
	if (from === to) return [];
	const out = execFileSync("git", ["diff", "--name-only", "-z", from, to], {
		cwd,
	});
	return out
		.toString("utf8")
		.split("\0")
		.map((s) => s.trim())
		.filter(Boolean);
}

/**
 * Extract the build-relevant segment of native-distribution.yml:
 * the top-level env block plus the jobs.native definition with
 * job-level needs/if lines (four-space indent) removed. Trigger
 * paths, permissions, header comments, and the guard, android and
 * summary jobs are deliberately outside this segment because they do
 * not change what the five native jobs compile or stage.
 *
 * @param {string} text Workflow file content.
 * @returns {string} Build-relevant segment.
 */
function extractNativeWorkflowBuildSegment(text) {
	const lines = String(text).split("\n");
	const envStart = lines.findIndex((l) => /^env:\s*$/.test(l));
	const nativeStart = lines.findIndex((l) => /^ {2}native:\s*$/.test(l));
	if (envStart < 0 || nativeStart < 0) {
		throw new Error(
			"native-distribution.yml is missing its env block or jobs.native definition; refusing to fingerprint it",
		);
	}
	let envEnd = lines.length;
	for (let i = envStart + 1; i < lines.length; i += 1) {
		if (/^[A-Za-z][\w-]*:/.test(lines[i])) {
			envEnd = i;
			break;
		}
	}
	let nativeEnd = lines.length;
	for (let i = nativeStart + 1; i < lines.length; i += 1) {
		if (/^ {2}[A-Za-z][\w-]*:\s*$/.test(lines[i])) {
			nativeEnd = i;
			break;
		}
	}
	const envLines = lines.slice(envStart, envEnd);
	const nativeLines = lines
		.slice(nativeStart, nativeEnd)
		.filter((l) => !/^ {4}(needs|if):/.test(l));
	return `${envLines.join("\n")}\n--- jobs.native ---\n${nativeLines.join("\n")}\n`;
}

/**
 * Whether a path is a native build input by location alone. The
 * workflow file is handled separately through its build segment, so
 * this returns false for that path.
 *
 * @param {string} file Repo-relative path.
 * @returns {boolean} True when the path feeds the native build.
 */
function isNativePath(file) {
	if (file.startsWith("engine/")) return true;
	if (file.startsWith("python/")) return true;
	// lib/** is the JavaScript loader/downloader: it never reaches
	// the compiler or staging step, so a JS-only change must not
	// trigger a native rebuild (the guard relies on this). Native
	// inputs under lib/ do not exist; anything compiled lives in
	// engine/ (fingerprinted above).
	return NATIVE_EXACT_PATHS.has(file);
}

/**
 * Read a file at a commit through git.
 *
 * @param {string} cwd Working directory for git.
 * @param {string} sha Commit SHA.
 * @param {string} file Repo-relative path.
 * @returns {string} File content.
 */
function gitShow(cwd, sha, file) {
	return execFileSync("git", ["show", `${sha}:${file}`], {
		cwd,
		encoding: "utf8",
	});
}

/**
 * Map each native input path to its blob ID at a commit.
 *
 * @param {string} cwd Working directory for git.
 * @param {string} sha Commit SHA.
 * @returns {Map<string, string>} Path to blob ID.
 */
function nativeTreeEntries(cwd, sha) {
	const out = execFileSync(
		"git",
		["ls-tree", "-r", "-z", sha, "--", ...NATIVE_INPUT_PATHS],
		{ cwd },
	).toString("utf8");
	const entries = new Map();
	for (const record of out.split("\0")) {
		if (!record.trim()) continue;
		const tab = record.indexOf("\t");
		if (tab < 0) continue;
		const meta = record.slice(0, tab).split(" ");
		const blob = meta[2];
		const file = record.slice(tab + 1);
		if (blob && file) entries.set(file, blob);
	}
	return entries;
}

/**
 * Compute the native input fingerprint at a commit.
 *
 * @param {string} cwd Working directory for git.
 * @param {string} sha Commit SHA.
 * @returns {{ fingerprint: string, entries: Map<string, string>, workflowSegmentHash: string }} Fingerprint details.
 */
function nativeFingerprint(cwd, sha) {
	const entries = nativeTreeEntries(cwd, sha);
	const workflowText = gitShow(cwd, sha, NATIVE_WORKFLOW);
	const workflowSegmentHash = sha256Text(
		extractNativeWorkflowBuildSegment(workflowText),
	);
	const lines = [...entries.entries()]
		.map(([file, blob]) => `${file} ${blob}`)
		.concat(`${NATIVE_WORKFLOW}#build ${workflowSegmentHash}`)
		.sort();
	return {
		fingerprint: sha256Text(`${lines.join("\n")}\n`),
		entries,
		workflowSegmentHash,
	};
}

/**
 * List native input paths whose blob IDs differ between two maps.
 *
 * @param {Map<string, string>} a First map.
 * @param {Map<string, string>} b Second map.
 * @returns {string[]} Differing paths.
 */
function diffNativeEntries(a, b) {
	const out = [];
	const keys = new Set([...a.keys(), ...b.keys()]);
	for (const key of keys) {
		if (a.get(key) !== b.get(key)) out.push(key);
	}
	return out.sort();
}

/**
 * JSON stringify with sorted object keys for stable comparison.
 *
 * @param {unknown} value Value to stringify.
 * @returns {string} Stable JSON text.
 */
function stableStringify(value) {
	if (Array.isArray(value)) {
		return `[${value.map((v) => stableStringify(v)).join(",")}]`;
	}
	if (value && typeof value === "object") {
		const parts = Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`);
		return `{${parts.join(",")}}`;
	}
	return JSON.stringify(value);
}

/**
 * Copy a parsed package.json with LICENSE-MIT removed from files.
 *
 * @param {object} pkg Parsed package.json.
 * @returns {object} Copy without the consolidated entry.
 */
function stripLicenseMitFromFiles(pkg) {
	const copy = JSON.parse(JSON.stringify(pkg));
	if (Array.isArray(copy.files)) {
		copy.files = copy.files.filter((f) => f !== "LICENSE-MIT");
	}
	return copy;
}

/**
 * Check the universal-package contract at the release commit: the
 * root package.json is MIT, cross-platform (no os/cpu/libc), has no
 * optionalDependencies (platform npm packages are gone), ships
 * native/catalog.json, and packs no prebuilds/; and the deleted
 * platform templates really are deleted. The source commit is the
 * historical six-package layout and is intentionally unconstrained
 * here (the allowlist + fingerprint above guard what may change).
 *
 * @param {string} cwd Working directory for git.
 * @param {string} sourceSha Source commit.
 * @param {string} releaseSha Release commit.
 * @returns {string[]} Problems (empty when the contract holds).
 */
function packagingJsonProblems(cwd, sourceSha, releaseSha) {
	void sourceSha;
	const problems = [];
	let after;
	try {
		after = JSON.parse(gitShow(cwd, releaseSha, "package.json"));
	} catch (e) {
		problems.push(
			`package.json: cannot read release package.json (${e instanceof Error ? e.message : e})`,
		);
		return problems;
	}
	if (after.license !== "MIT") {
		problems.push(
			`package.json: license must be MIT at release, got ${JSON.stringify(after.license)}`,
		);
	}
	if (!/^\d+\.\d+\.\d+$/.test(String(after.version || ""))) {
		problems.push(`package.json: version must be x.y.z, got ${after.version}`);
	}
	for (const field of ["os", "cpu", "libc"]) {
		if (after[field] !== undefined) {
			problems.push(
				`package.json: "${field}" must be absent on the universal package`,
			);
		}
	}
	const optional = after.optionalDependencies || {};
	if (Object.keys(optional).length > 0) {
		problems.push(
			`package.json: optionalDependencies must be absent/empty in the universal layout (found: ${Object.keys(optional).join(", ")})`,
		);
	}
	const files = Array.isArray(after.files) ? after.files : [];
	if (!files.includes("native/catalog.json")) {
		problems.push(
			'package.json: "files" must include native/catalog.json (the pinned prebuild catalog ships in the tarball)',
		);
	}
	if (files.some((f) => String(f).startsWith("prebuilds"))) {
		problems.push(
			'package.json: "files" must not include prebuilds/ (native binaries are downloaded on first use, never packed)',
		);
	}
	for (const file of PLATFORM_PACKAGE_FILES) {
		const probe = spawnSync(
			"git",
			["cat-file", "-e", `${releaseSha}:${file}`],
			{ cwd },
		);
		if (probe.status === 0) {
			problems.push(
				`${file}: platform npm packages were removed by the universal-package migration; this file must not exist at release`,
			);
		}
	}
	return problems;
}

/**
 * Decide whether native inputs changed between two commits. Used by
 * the native-distribution guard job so packaging-only pushes skip
 * the five compile jobs while real native changes still run them.
 *
 * @param {string} cwd Working directory for git.
 * @param {string} beforeSha Older commit (full SHA).
 * @param {string} afterSha Newer commit (full SHA).
 * @returns {{ changedFiles: string[], nativeChangedFiles: string[], shouldRun: boolean }} Decision.
 */
function hasNativeInputChanges(cwd, beforeSha, afterSha) {
	const changedFiles = listChangedFiles(cwd, beforeSha, afterSha);
	const nativeChangedFiles = [];
	for (const file of changedFiles) {
		if (file === NATIVE_WORKFLOW) {
			const beforeHash = sha256Text(
				extractNativeWorkflowBuildSegment(
					gitShow(cwd, beforeSha, NATIVE_WORKFLOW),
				),
			);
			const afterHash = sha256Text(
				extractNativeWorkflowBuildSegment(
					gitShow(cwd, afterSha, NATIVE_WORKFLOW),
				),
			);
			if (beforeHash !== afterHash) {
				nativeChangedFiles.push(`${NATIVE_WORKFLOW}#build`);
			}
		} else if (isNativePath(file)) {
			nativeChangedFiles.push(file);
		}
	}
	return {
		changedFiles,
		nativeChangedFiles: nativeChangedFiles.sort(),
		shouldRun: nativeChangedFiles.length > 0,
	};
}

/**
 * Verify a source run through the GitHub API with gh. Fails closed
 * on any missing field or mismatch.
 *
 * @param {string} repo Owner/repo slug.
 * @param {string} runId Numeric run ID.
 * @param {string} expectedSha Full source SHA the run must match.
 * @returns {string} Head SHA reported by the run.
 */
function verifyGhRun(repo, runId, expectedSha) {
	if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
		throw new Error(
			"--repo owner/repo is required for gh verification (or pass --skip-gh in offline tests only)",
		);
	}
	if (!/^\d+$/.test(runId)) {
		throw new Error(`source run ID must be numeric, got: ${runId}`);
	}
	let raw;
	try {
		raw = execFileSync("gh", ["api", `repos/${repo}/actions/runs/${runId}`], {
			encoding: "utf8",
		});
	} catch (e) {
		throw new Error(
			`gh verification failed for run ${runId} in ${repo}; refusing to reuse artifacts without it (${e instanceof Error ? e.message : e})`,
			{ cause: e },
		);
	}
	let run;
	try {
		run = JSON.parse(raw);
	} catch {
		throw new Error(`gh returned non-JSON for run ${runId}; refusing reuse`);
	}
	const problems = [];
	if (run.id !== Number(runId)) problems.push(`run id is ${run.id}`);
	if (run.path !== NATIVE_WORKFLOW) {
		problems.push(`workflow path is ${JSON.stringify(run.path)}`);
	}
	if (run.status !== "completed")
		problems.push(`status is ${JSON.stringify(run.status)}`);
	if (run.conclusion !== "success")
		problems.push(`conclusion is ${JSON.stringify(run.conclusion)}`);
	if (typeof run.head_sha !== "string" || !run.head_sha) {
		problems.push("head_sha is missing");
	} else if (expectedSha && run.head_sha !== expectedSha) {
		problems.push(`head_sha ${run.head_sha} != expected ${expectedSha}`);
	}
	if (problems.length) {
		throw new Error(
			`source run ${runId} failed verification: ${problems.join("; ")}`,
		);
	}
	return run.head_sha;
}

/**
 * Verify that artifacts from an explicit source run may be reused
 * for a release commit. Throws with all problems found.
 *
 * @param {object} opts Options.
 * @param {string} opts.cwd Repo directory.
 * @param {string} opts.sourceRunId Explicit run ID.
 * @param {string} [opts.sourceShaInput] Expected source SHA (optional).
 * @param {string} [opts.releaseShaInput] Release SHA (default HEAD).
 * @param {string} [opts.repo] Owner/repo for gh verification.
 * @param {boolean} [opts.skipGh] Skip gh (offline tests only).
 * @returns {{ sourceSha: string, releaseSha: string, sourceRunId: string, fingerprint: string, changedFiles: string[] }} Verification result.
 */
function verifyReuse(opts) {
	const { cwd, sourceRunId, sourceShaInput, releaseShaInput, repo, skipGh } =
		opts;
	if (!sourceRunId || !/^\d+$/.test(String(sourceRunId))) {
		throw new Error(
			"an explicit numeric --source-run-id is required; refusing implicit or latest-success run selection",
		);
	}
	const releaseSha = resolveSha(cwd, releaseShaInput || "HEAD");
	let sourceSha = null;
	if (sourceShaInput) {
		sourceSha = resolveSha(cwd, sourceShaInput);
	}
	if (!skipGh) {
		const derived = verifyGhRun(repo, String(sourceRunId), sourceSha || "");
		const derivedSha = resolveSha(cwd, derived);
		if (sourceSha && sourceSha !== derivedSha) {
			throw new Error(
				`source run ${sourceRunId} head ${derivedSha} != supplied source SHA ${sourceSha}`,
			);
		}
		sourceSha = derivedSha;
	}
	if (!sourceSha) {
		throw new Error(
			"source SHA is required (pass --source-sha, or verify the run with gh so it can be derived)",
		);
	}

	const problems = [];
	const ancestor = spawnSync(
		"git",
		["merge-base", "--is-ancestor", sourceSha, releaseSha],
		{ cwd },
	);
	if (ancestor.status !== 0) {
		problems.push(
			`source ${sourceSha} is not the release ${releaseSha} or an ancestor of it`,
		);
	}

	const changedFiles = listChangedFiles(cwd, sourceSha, releaseSha);
	const notAllowed = changedFiles.filter((f) => !REUSE_ALLOWLIST.has(f));
	if (notAllowed.length) {
		problems.push(
			`files changed since source run are not in the exact reuse allowlist for this release: ${notAllowed.join(", ")}`,
		);
	}

	const fpSource = nativeFingerprint(cwd, sourceSha);
	const fpRelease = nativeFingerprint(cwd, releaseSha);
	if (fpSource.fingerprint !== fpRelease.fingerprint) {
		const differing = diffNativeEntries(fpSource.entries, fpRelease.entries);
		if (fpSource.workflowSegmentHash !== fpRelease.workflowSegmentHash) {
			differing.push(`${NATIVE_WORKFLOW}#build`);
		}
		problems.push(
			`native input fingerprint differs between source and release (differing inputs: ${differing.sort().join(", ") || "unknown"}); dispatch a fresh native-distribution run at the release commit`,
		);
	}

	for (const problem of packagingJsonProblems(cwd, sourceSha, releaseSha)) {
		problems.push(problem);
	}

	if (problems.length) {
		throw new Error(
			`native reuse verification FAILED:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
		);
	}
	return {
		sourceSha,
		releaseSha,
		sourceRunId: String(sourceRunId),
		fingerprint: fpRelease.fingerprint,
		changedFiles,
	};
}

/**
 * Append key=value lines to $GITHUB_OUTPUT and a short summary to
 * $GITHUB_STEP_SUMMARY when those variables are present.
 *
 * @param {string[]} lines Key=value lines.
 * @param {string[]} summary Markdown lines.
 * @returns {void}
 */
function writeGithubOutputs(lines, summary) {
	if (process.env.GITHUB_OUTPUT) {
		fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
	}
	if (process.env.GITHUB_STEP_SUMMARY) {
		fs.appendFileSync(
			process.env.GITHUB_STEP_SUMMARY,
			`${summary.join("\n")}\n`,
		);
	}
}

/**
 * Parse a --flag value pair from argv.
 *
 * @param {string[]} argv Arguments.
 * @param {string} flag Flag name.
 * @returns {string | null} Flag value, or null when absent.
 */
function flagValue(argv, flag) {
	const i = argv.indexOf(flag);
	return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

/**
 * CLI entry point.
 *
 * @returns {void}
 */
function main() {
	const argv = process.argv.slice(2);
	try {
		if (argv.includes("--native-changes")) {
			const i = argv.indexOf("--native-changes");
			const beforeRaw = argv[i + 1];
			const afterRaw = argv[i + 2];
			if (!beforeRaw || !afterRaw || beforeRaw.startsWith("--")) {
				throw new Error("usage: --native-changes BEFORE_SHA AFTER_SHA");
			}
			const beforeSha = resolveSha(root, beforeRaw);
			const afterSha = resolveSha(root, afterRaw);
			const decision = hasNativeInputChanges(root, beforeSha, afterSha);
			const lines = [
				`should_run=${decision.shouldRun}`,
				`before_sha=${beforeSha}`,
				`after_sha=${afterSha}`,
				`native_changed_files=${decision.nativeChangedFiles.join(",")}`,
			];
			for (const line of lines) console.log(line);
			writeGithubOutputs(lines, [
				"### Native input guard",
				"",
				`- should_run: ${decision.shouldRun}`,
				`- native_changed_files: ${decision.nativeChangedFiles.join(", ") || "(none)"}`,
			]);
			return;
		}

		const sourceRunId =
			flagValue(argv, "--source-run-id") ||
			process.env.CHELSEA_SOURCE_RUN_ID ||
			"";
		const result = verifyReuse({
			cwd: root,
			sourceRunId,
			sourceShaInput: flagValue(argv, "--source-sha") || "",
			releaseShaInput: flagValue(argv, "--release-sha") || "HEAD",
			repo: flagValue(argv, "--repo") || "",
			skipGh: argv.includes("--skip-gh"),
		});
		console.log(
			`native-reuse OK: source run ${result.sourceRunId} at ${result.sourceSha} is reusable for release ${result.releaseSha} (changed files: ${result.changedFiles.length}, all allowlisted; native fingerprint unchanged)`,
		);
		const lines = [
			`source_sha=${result.sourceSha}`,
			`source_run_id=${result.sourceRunId}`,
			`release_sha=${result.releaseSha}`,
			`native_fingerprint=${result.fingerprint}`,
			`changed_files=${result.changedFiles.length}`,
		];
		for (const line of lines) console.log(line);
		writeGithubOutputs(lines, [
			"### Native reuse verification",
			"",
			`- source run: ${result.sourceRunId} at \`${result.sourceSha}\``,
			`- release commit: \`${result.releaseSha}\``,
			`- native fingerprint: \`${result.fingerprint}\``,
			`- changed files since source: ${result.changedFiles.length} (all in the exact reuse allowlist)`,
		]);
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e));
		process.exit(1);
	}
}

if (require.main === module) {
	main();
}

module.exports = {
	NATIVE_INPUT_PATHS,
	NATIVE_WORKFLOW,
	PACKAGING_JSON_FILES,
	PLATFORM_PACKAGE_FILES,
	REUSE_ALLOWLIST,
	extractNativeWorkflowBuildSegment,
	hasNativeInputChanges,
	isNativePath,
	nativeFingerprint,
	packagingJsonProblems,
	resolveSha,
	stripLicenseMitFromFiles,
	stableStringify,
	verifyReuse,
};
