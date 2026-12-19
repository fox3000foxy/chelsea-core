"use strict";

/**
 * Bundled-model checksum audit for chelsea-core 0.1.0.
 *
 * Verifies that models/*.onnx present in the tree match the pinned
 * SHA-256 + byte sizes in models/catalog.json (the approved
 * models-v1 release assets; NO .onnx ships in the npm tarball), and
 * that models/SHA256SUMS (when present) agrees. Model binaries are
 * staged, not committed:
 * run `bash scripts/fetch-models.sh` to (re)create them from the
 * pinned upstream conversions, then re-run this audit.
 *
 * Usage:
 *   node scripts/audit-models.cjs            verify pins
 *   node scripts/audit-models.cjs --write-sums   rewrite models/SHA256SUMS
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const modelsDir = path.join(root, "models");
const catalogPath = path.join(modelsDir, "catalog.json");

if (!fs.existsSync(catalogPath)) {
	console.error(`missing ${path.relative(root, catalogPath)}`);
	process.exit(1);
}
const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
const problems = [];
const lines = [];

for (const entry of catalog.models || []) {
	const file = path.join(modelsDir, entry.file);
	if (!fs.existsSync(file)) {
		problems.push(
			`missing bundled model ${entry.file} — run: bash scripts/fetch-models.sh`,
		);
		continue;
	}
	const bytes = fs.readFileSync(file);
	const sha = crypto.createHash("sha256").update(bytes).digest("hex");
	if (bytes.length !== entry.bytes)
		problems.push(
			`${entry.file}: size mismatch (got ${bytes.length}, pinned ${entry.bytes})`,
		);
	if (sha !== entry.sha256)
		problems.push(`${entry.file}: sha256 mismatch (got ${sha})`);
	lines.push(`${sha}  ${entry.file}`);
	console.log(`${sha}  ${entry.file} (${bytes.length} bytes)`);
}

// No unlisted .onnx may sit in models/ (it would otherwise be packed).
if (fs.existsSync(modelsDir)) {
	const allowed = new Set((catalog.models || []).map((m) => m.file));
	for (const name of fs.readdirSync(modelsDir)) {
		if (name.endsWith(".onnx") && !allowed.has(name))
			problems.push(`unlisted .onnx in models/: ${name}`);
	}
}

const sumsPath = path.join(modelsDir, "SHA256SUMS");
if (process.argv.includes("--write-sums") && !problems.length) {
	fs.writeFileSync(sumsPath, `${lines.sort().join("\n")}\n`);
	console.log(`wrote ${path.relative(root, sumsPath)}`);
} else if (fs.existsSync(sumsPath)) {
	for (const line of fs.readFileSync(sumsPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
		if (!m) problems.push(`malformed SHA256SUMS line: ${line}`);
		else {
			const want = lines.find((l) => l.endsWith(`  ${m[2]}`));
			if (!want || want.slice(0, 64) !== m[1])
				problems.push(`SHA256SUMS mismatch for ${m[2]}`);
		}
	}
}

if (problems.length) {
	console.error("model audit FAILED:");
	for (const p of problems) console.error(`  - ${p}`);
	process.exit(1);
}
console.log(
	`model audit OK: ${lines.length} bundled models match catalog.json pins (SHA-256)`,
);
