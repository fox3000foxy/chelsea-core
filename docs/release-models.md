# Release runbook: models-v1 assets + npm 0.1.1 (supervisor steps)

Status (2026-12-19): the `models-v1` release **exists** with the five
pinned ONNX assets plus `LICENSES.md`/`SHA256SUMS`; do not recreate
or modify it from this runbook. The five pinned ONNX files ship as
GitHub release assets on tag `models-v1`; the npm tarball carries
only the catalog pins (`models/catalog.json`, `models/SHA256SUMS`)
and license texts. Nothing is published to npm by this runbook.
Chelsea code: MIT, Copyright (c) 2026 fox3000foxy (`LICENSE`).

## 1. Verify the staged pins (local, before anything is uploaded)

```sh
cd /home/lsannier/projects/audio/chelsea-core
node scripts/audit-models.cjs        # all five SHA-256/size pins must match
npm run pack:check                   # license/platform/no-.onnx gate
```

If `models/*.onnx` are absent, stage them first - all five download
from the `models-v1` release, SHA-256-verified against the catalog
pins (including `freev.onnx`; the old local-only `FREEV_ONNX_SRC`
staging requirement is gone, though the override is still honoured
when explicitly set):

```sh
bash scripts/fetch-models.sh
node scripts/audit-models.cjs
```

## 2. Create the dedicated models release and upload the five assets

**Already done (2026-12-19) - do not re-run.** The commands below are
kept as the historical record of how the release was created. Asset
names match `models/catalog.json` exactly - the downloader builds
`<baseUrl>/<file>` URLs from them.

```sh
gh release create models-v1 \
  --repo fox3000foxy/chelsea-core \
  --title "models-v1" \
  --notes "Pinned chelsea-core 0.1.0 models (fbank/asr/gtm/dit/freev). SHA-256 pins: models/catalog.json in the npm package. Licenses: models/LICENSES.md."

gh release upload models-v1 \
  models/fbank.onnx models/asr.onnx models/gtm.onnx models/dit.onnx models/freev.onnx \
  --repo fox3000foxy/chelsea-core
```

## 3. Verify the published assets against the pins

```sh
gh release view models-v1 --repo fox3000foxy/chelsea-core
gh api repos/fox3000foxy/chelsea-core/releases/tags/models-v1 \
  --jq '.assets[] | [.name, .size, .digest] | @tsv'
# Each digest must read sha256:<pin from models/catalog.json> and each
# size must equal the catalog "bytes" value.
```

## 4. Real-download test (cold cache, once the release exists)

Exercised 2026-12-19: all five release assets downloaded and matched
the catalog size+SHA-256 pins, and the cold-cache runtime download
(step below) succeeds. Re-running it remains the end-to-end check
after any catalog change.

```sh
export XDG_CACHE_HOME="$(mktemp -d)"
node -e "const {ChelseaSync, loadBuiltinEmbedding} = require('./lib/index.cjs'); const s = new ChelseaSync(loadBuiltinEmbedding('skye').values); console.log('models:', s.modelsPath); console.log('finite:', s.process(new Float32Array(960)).every(Number.isFinite)); s.close();"
# Expect: download progress on stderr (TTY only), models under
# $XDG_CACHE_HOME/chelsea-core/models-v1/, finite: true.
# Offline reuse check: repeat with CHELSEA_MODELS_BASE_URL=http://127.0.0.1:1/models-v1
# - it must still succeed without network.
```

## 5. Publish npm 0.1.1 (deliberate manual step, CI only)

Publishing never happens from a developer machine. The release script
validates the exact commit, creates the annotated tag embedding the
verified source metadata, creates the GitHub release with the same
metadata, and the release published event then triggers the publish
workflow automatically. The publish workflow assembles the six
tarballs from the CI artifacts of an explicitly selected
native-distribution source run and publishes them via OIDC trusted
publishing with no npm token. The five platform packages publish
first and the main package publishes last.

For 0.1.1 the five native prebuilds are reused from successful run
50512867211 at cafbd227ca6ea5c0f5a02bab14fd46135e5b1b1d without
recompilation. `scripts/verify-native-reuse.cjs` (called by both
`scripts/publish-package.sh` and `publish.yml`) fails closed unless
that run is a completed success of the native-distribution workflow
at the claimed source SHA, the source SHA is the release commit or
an ancestor of it, every changed file is in the exact reuse
allowlist for this release, the native input fingerprint (engine,
lib, python, staging scripts, platform loaders, workflow build
segment) is unchanged, and the package.json diffs remove only the
LICENSE-MIT files entry. Any native input change requires a fresh
native-distribution dispatch at the release commit instead. The
assembled manifest records both `sourceSha`/`sourceRunId` and
`releaseSha` plus the fingerprint. Owner listening validation and
npm OIDC trusted-publisher bootstrap for the six packages are still
pending at the time of the dry run, so no real publication happens
yet.

```sh
# Local rehearsal. Creates nothing (no tag, no release, no publish):
bash scripts/publish-package.sh --dry-run --source-run-id 50512867211
npm run pack:check
CHELSEA_MODELS_SILENT=1 node scripts/pack-smoke.cjs   # pack, install and inference rehearsal

# Real release. Requires a clean tree on main at origin/main, the
# explicit verified source run below (or a fresh successful
# native-distribution run at the release commit), the models-v1
# assets above, and trusted-publishing configuration for all six npm
# packages (see blockers below):
CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package -- --source-run-id 50512867211

# That pushes the annotated tag v0.1.1 (embedding source_run_id,
# source_sha and release_sha) and creates GitHub release v0.1.1 with
# the same metadata. Creating the release triggers Publish Package
# automatically through its release published event: exact-commit
# verification uses the remote peeled tag target (git ls-remote,
# never git fetch --tags, which fails after checkout force-updates
# the local tag ref), native artifacts are reused from the verified
# source run, and no extra manual publish command is needed. A rerun
# after a partial publish skips only packages whose registry tarball
# SHA-256 matches the assembled tarball; anything else fails closed.
#
# Manual dispatch from main remains for dry-run rehearsal and for
# recovery of the already published v0.1.1 release (whose tag
# annotation predates the metadata lines and whose release event
# cannot retrigger). Dispatch from main so the workflow file comes
# from main, and name the existing tag explicitly; the tagged tree
# is checked out and verified, and the tag/release are not moved:
gh workflow run publish.yml --ref main -f confirm=dry-run -f dry_run=true -f source_run_id=50512867211
gh workflow run publish.yml --ref main -f confirm=publish -f dry_run=false -f source_run_id=50512867211 -f release_tag=v0.1.1 -f expected_sha=c60eb02f164dcf8f8ee72090a0f15c8510cfcec5

# Equivalent without gh: GitHub Actions, Publish Package workflow,
# run workflow from main, confirm=publish, dry_run=false,
# release_tag=v0.1.1.
```

There is no direct `npm publish` path for 0.1.1. A local publish
would bypass the exact-commit CI assembly, the tarball audits, and
OIDC trusted publishing.

Then verify a clean install from the published packages. npm selects
the one platform package matching the host through the main package
`optionalDependencies`; model weights still download on first use
into the verified per-user cache:

```sh
mkdir -p /tmp/chelsea-clean && cd /tmp/chelsea-clean
npm init -y && npm install chelsea-core@0.1.1
node -e "const {Chelsea, loadBuiltinEmbedding} = require('chelsea-core'); (async () => { const v = await Chelsea.create(loadBuiltinEmbedding('skye').values); console.log(v.modelsPath, (await v.process(new Float32Array(960))).every(Number.isFinite)); await v.close(); })();"
```

## Remaining blockers / known gaps (decide before or at publish)

1. **Real `models-v1` download**: resolved - the release exists and
   all five assets match the catalog pins on actual download
   (2026-12-19); CI stages them with `scripts/fetch-models.sh`.
2. **ORT binary provenance**: the staged local `libonnxruntime.so.1`
   (sha256 `6c1585d1…638f`) is the legacy API-21 custom build, not
   the digest-pinned upstream 1.32.0 asset (API 32, sha256
   `4213d6d8…52fc`). Full upstream notices ship in
   `ORT-THIRD-PARTY-NOTICES.txt`; the exact bundled-component list of
   the legacy binary is unconfirmed (see `THIRD_PARTY_NOTICES.md`).
   CI always restages the upstream asset via `scripts/fetch-deps.sh`
   (`CHELSEA_REQUIRE_PINNED_ORT=1` refuses the legacy tree); a local
   prebuild staged from the legacy tree must not be described as
   pinned-upstream.
3. **RNNoise legacy `.a` vs from-source acoustics differ** (37.4%
   pitch-0 RMSΔ) - validated Linux acoustics use the legacy archive;
   unresolved (see `docs/distribution.md`).
4. **Platform scope (0.1.1)**: five desktop platform packages ship
   as optionalDependencies of the main package (linux-x64-glibc,
   linux-arm64-glibc, darwin-arm64, win32-x64, win32-arm64). Their
   verification scope is the recorded CI pipeline in
   `docs/distribution.md` (build, model-free smoke, staging audit,
   models audit, pack or wheel audit on the native runner). Node
   model-backed inference is locally verified only on Linux x64; no
   listening test or Node inference run is claimed for the other
   four targets until recorded.
5. **Python/Kotlin bindings** keep explicit-paths models (no cache
   download). The 0.1.1 npm publish target is the Node package set.
6. **npm trusted publishing (OIDC)**: `publish.yml` uses no npm token
   at all. A trusted publisher must exist on npmjs.com for each of
   the six packages (`chelsea-core` plus the five
   `chelsea-core-<tag>` packages), each bound to organization
   `fox3000foxy`, repository `chelsea-core`, workflow file
   `publish.yml`, with publish permission and no environment name.
   With npm 11.5.1 or newer the owner can configure each one with:

   ```sh
   npm trust github chelsea-core --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   npm trust github chelsea-core-linux-x64-glibc --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   npm trust github chelsea-core-linux-arm64-glibc --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   npm trust github chelsea-core-darwin-arm64 --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   npm trust github chelsea-core-win32-x64 --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   npm trust github chelsea-core-win32-arm64 --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   ```

   These commands need an interactive npm login with one-time
   passwords and must be run by the account owner; they were not run
   while preparing 0.1.1. If npm refuses to configure a platform
   package before its first publish exists, publish that one package
   first through the npmjs.com trusted-publisher form for a package
   you own (or a one-time manual publish by the owner), configure
   trust immediately afterwards, and only then run the full workflow.
   Verify the result with `npm trust list <package>` for all six
   names before dispatching `confirm=publish`. A dry-run dispatch
   (`npm publish --dry-run`) proves assembly and tarball validity
   without proving the OIDC trust relationship itself.

## Cache / download behaviour reference

- Cache root: `$CHELSEA_CACHE_DIR`, else `$XDG_CACHE_HOME/chelsea-core`,
  else `~/.cache/chelsea-core`; models in `models-v1/` beneath it.
- Options: `cacheDir`, `modelBaseUrl`, `downloadModels: false`,
  `silent: true`, `onProgress`, `downloadTimeoutMs`, `lockTimeoutMs`
  (env: `CHELSEA_CACHE_DIR`, `CHELSEA_MODELS_BASE_URL`,
  `CHELSEA_DOWNLOAD_MODELS=0`, `CHELSEA_MODELS_SILENT=1`).
- Guarantees: size+SHA-256 verification, atomic temp+rename,
  cross-process lock, offline reuse, corrupt-cache repair, explicit
  overrides (`options.models` / `$CHELSEA_MODELS`) never downloaded.
