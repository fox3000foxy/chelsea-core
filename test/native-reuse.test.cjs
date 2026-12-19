"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
	extractNativeWorkflowBuildSegment,
	hasNativeInputChanges,
	isNativePath,
	stripLicenseMitFromFiles,
	verifyReuse,
} = require("../scripts/verify-native-reuse.cjs");

const SAMPLE_WORKFLOW = `name: Native distribution (phase 8)
on:
  push:
    paths:
      - 'engine/**'
      - 'package.json'
permissions:
  contents: read
env:
  ORT_VERSION: "1.32.0"
jobs:
  native:
    runs-on: ubuntu-latest
    steps:
      - run: cmake -S engine -B build
  android:
    steps:
      - run: echo android
`;

test("native-reuse: workflow segment ignores triggers, guard edits and job needs/if", () => {
	const before = extractNativeWorkflowBuildSegment(SAMPLE_WORKFLOW);
	const triggersOnly = SAMPLE_WORKFLOW.replace(
		"      - 'package.json'\n",
		"      - 'engine/**'\n      - 'docs/**'\n",
	);
	assert.equal(extractNativeWorkflowBuildSegment(triggersOnly), before);
	const withGuardLines = SAMPLE_WORKFLOW.replace(
		"  native:\n",
		"  native:\n    needs: guard\n    if: needs.guard.outputs.should_run == 'true'\n",
	).replace(
		"  android:\n",
		"  android:\n    if: needs.guard.outputs.should_run == 'true'\n",
	);
	assert.equal(extractNativeWorkflowBuildSegment(withGuardLines), before);
});

test("native-reuse: workflow segment changes on env or build step edits", () => {
	const before = extractNativeWorkflowBuildSegment(SAMPLE_WORKFLOW);
	const ortBump = SAMPLE_WORKFLOW.replace('"1.32.0"', '"1.33.0"');
	assert.notEqual(extractNativeWorkflowBuildSegment(ortBump), before);
	const stepEdit = SAMPLE_WORKFLOW.replace(
		"cmake -S engine -B build",
		"cmake -S engine -B build -DCHELSEA_BUILD_CLI=ON",
	);
	assert.notEqual(extractNativeWorkflowBuildSegment(stepEdit), before);
});

test("native-reuse: native path classification", () => {
	assert.equal(isNativePath("engine/src/main.c"), true);
	// The JavaScript loader/downloader never reaches the compiler or
	// staging step, so lib/** changes must NOT trigger a rebuild.
	assert.equal(isNativePath("lib/index.cjs"), false);
	assert.equal(isNativePath("lib/native.cjs"), false);
	assert.equal(isNativePath("lib/download-native.cjs"), false);
	assert.equal(isNativePath("native/catalog.json"), false);
	assert.equal(isNativePath("python/chelsea_core/__init__.py"), true);
	assert.equal(isNativePath("scripts/fetch-deps.sh"), true);
	assert.equal(isNativePath("scripts/stage-prebuild.sh"), true);
	assert.equal(
		isNativePath("platforms/chelsea-core-win32-x64/index.cjs"),
		false,
	);
	assert.equal(
		isNativePath("platforms/chelsea-core-win32-x64/package.json"),
		false,
	);
	assert.equal(isNativePath("scripts/assemble-release.cjs"), false);
	assert.equal(isNativePath("scripts/verify-native-reuse.cjs"), false);
	assert.equal(isNativePath("THIRD_PARTY_NOTICES.md"), false);
	assert.equal(isNativePath(".github/workflows/publish.yml"), false);
	// The workflow file is judged by its build segment, not by path.
	assert.equal(
		isNativePath(".github/workflows/native-distribution.yml"),
		false,
	);
});

test("native-reuse: package.json packaging-only comparison helper", () => {
	// Kept as a pure helper for historical fixture comparisons; the
	// release contract itself is enforced by packagingJsonProblems
	// inside verifyReuse (exercised by the fixture-repo test below).
	const before = {
		name: "chelsea-core",
		files: ["LICENSE", "LICENSE-MIT", "CREDITS.md"],
	};
	const after = { name: "chelsea-core", files: ["LICENSE", "CREDITS.md"] };
	assert.deepEqual(stripLicenseMitFromFiles(before), after);
	const versionBump = { ...after, version: "0.2.0" };
	assert.notDeepEqual(stripLicenseMitFromFiles(before), versionBump);
});

/**
 * Build a minimal git repo with the shapes verifyReuse reads.
 *
 * @param {string} dir Repo directory.
 * @returns {void}
 */
function writeFixture(dir) {
	const write = (rel, content) => {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	};
	const pkg = (name) =>
		JSON.stringify(
			{
				name,
				version: "0.1.1",
				license: "MIT",
				files: ["index.cjs", "LICENSE-MIT", "THIRD_PARTY_NOTICES.md"],
			},
			null,
			2,
		);
	// Source layout is the historical six-package one: root package
	// with five optionalDependencies plus platform templates.
	write(
		"package.json",
		JSON.stringify(
			{
				name: "chelsea-core",
				version: "0.1.1",
				license: "MIT",
				optionalDependencies: {
					"chelsea-core-linux-x64-glibc": "0.1.1",
				},
				files: ["lib/", "LICENSE-MIT"],
			},
			null,
			2,
		),
	);
	for (const tag of [
		"darwin-arm64",
		"linux-arm64-glibc",
		"linux-x64-glibc",
		"win32-arm64",
		"win32-x64",
	]) {
		write(
			`platforms/chelsea-core-${tag}/package.json`,
			pkg(`chelsea-core-${tag}`),
		);
		write(`platforms/chelsea-core-${tag}/index.cjs`, '"use strict";\n');
	}
	write(".github/workflows/native-distribution.yml", SAMPLE_WORKFLOW);
	write("engine/example.c", "v1\n");
	write("lib/index.cjs", '"use strict";\n');
	write("python/chelsea_core/__init__.py", "");
	write("scripts/fetch-deps.sh", "v1\n");
	write("scripts/stage-prebuild.sh", "v1\n");
	write("scripts/audit-artifacts.cjs", "v1\n");
	write("scripts/audit-models.cjs", "v1\n");
	write("scripts/fetch-models.sh", "v1\n");
	write("scripts/audit-wheel.py", "v1\n");
	write(".gitattributes", "* text=auto\n");
	write("models/catalog.json", "{}\n");
	write("models/LICENSES.md", "licenses\n");
	write("models/SHA256SUMS", "sums\n");
	write("THIRD_PARTY_NOTICES.md", "notice v1\n");
}

/**
 * Run git in a fixture repo and return trimmed stdout.
 *
 * @param {string} dir Repo directory.
 * @param {string[]} args Git arguments.
 * @returns {string} Stdout.
 */
function git(dir, args) {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

test("native-reuse: packaging-only descendant passes, native change is rejected", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chelsea-reuse-"));
	try {
		git(dir, ["init", "-q"]);
		git(dir, ["config", "user.email", "test@example.invalid"]);
		git(dir, ["config", "user.name", "Reuse Test"]);
		writeFixture(dir);
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-q", "-m", "source"]);
		const sourceSha = git(dir, ["rev-parse", "HEAD"]);

		// Packaging/loader-only descendant (universal migration):
		// consolidate the MIT notice, bump to the universal root
		// package.json, delete the platform templates, add the JS
		// loader files, and edit only the workflow trigger paths.
		fs.writeFileSync(path.join(dir, "THIRD_PARTY_NOTICES.md"), "notice v2\n");
		fs.writeFileSync(
			path.join(dir, "package.json"),
			`${JSON.stringify(
				{
					name: "chelsea-core",
					version: "0.1.2",
					license: "MIT",
					files: ["lib/", "native/catalog.json"],
				},
				null,
				2,
			)}\n`,
		);
		for (const tag of [
			"darwin-arm64",
			"linux-arm64-glibc",
			"linux-x64-glibc",
			"win32-arm64",
			"win32-x64",
		]) {
			fs.rmSync(path.join(dir, `platforms/chelsea-core-${tag}/package.json`), {
				force: true,
			});
			fs.rmSync(path.join(dir, `platforms/chelsea-core-${tag}/index.cjs`), {
				force: true,
			});
			fs.rmSync(path.join(dir, `platforms/chelsea-core-${tag}/README.md`), {
				force: true,
			});
		}
		// JS loader changes only: index tweak + new native loader +
		// the shipped native catalog. None of these is a native input.
		fs.writeFileSync(
			path.join(dir, "lib/index.cjs"),
			'"use strict";\n// loader v2\n',
		);
		fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
		fs.writeFileSync(
			path.join(dir, "lib/native.cjs"),
			'"use strict";\n// native downloader\n',
		);
		fs.mkdirSync(path.join(dir, "native"), { recursive: true });
		fs.writeFileSync(path.join(dir, "native/catalog.json"), "{}\n");
		const wfPath = path.join(dir, ".github/workflows/native-distribution.yml");
		fs.writeFileSync(
			wfPath,
			fs
				.readFileSync(wfPath, "utf8")
				.replace("      - 'package.json'\n", "      - 'docs/**'\n"),
		);
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-q", "-m", "packaging only"]);
		const packagingSha = git(dir, ["rev-parse", "HEAD"]);

		const ok = verifyReuse({
			cwd: dir,
			sourceRunId: "50512867211",
			sourceShaInput: sourceSha,
			releaseShaInput: packagingSha,
			repo: "",
			skipGh: true,
		});
		assert.equal(ok.sourceSha, sourceSha);
		assert.equal(ok.releaseSha, packagingSha);
		assert.equal(
			hasNativeInputChanges(dir, sourceSha, packagingSha).shouldRun,
			false,
		);

		// A further JS-loader-only change still must not trigger a
		// native rebuild (the guard skips actual JS-only changes).
		fs.writeFileSync(
			path.join(dir, "lib/index.cjs"),
			'"use strict";\n// loader v3\n',
		);
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-q", "-m", "js loader only"]);
		const jsOnlySha = git(dir, ["rev-parse", "HEAD"]);
		assert.equal(
			hasNativeInputChanges(dir, packagingSha, jsOnlySha).shouldRun,
			false,
		);

		// A native engine change on top must fail closed on both the
		// allowlist and the fingerprint.
		fs.writeFileSync(path.join(dir, "engine/example.c"), "v2\n");
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-q", "-m", "native change"]);
		const nativeSha = git(dir, ["rev-parse", "HEAD"]);
		assert.equal(
			hasNativeInputChanges(dir, jsOnlySha, nativeSha).shouldRun,
			true,
		);
		assert.throws(
			() =>
				verifyReuse({
					cwd: dir,
					sourceRunId: "50512867211",
					sourceShaInput: sourceSha,
					releaseShaInput: nativeSha,
					repo: "",
					skipGh: true,
				}),
			/native input fingerprint differs|not in the exact reuse allowlist/,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
