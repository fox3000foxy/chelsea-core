# Release runbook: models-v1 + native-v1 assets + npm 0.1.2 (supervisor steps)

Status (2026-12-19): the `models-v1` release **exists** with the five
pinned ONNX assets plus `LICENSES.md`/`SHA256SUMS`; do not recreate
or modify it from this runbook. The five pinned ONNX files ship as
GitHub release assets on tag `models-v1`, and the five pinned
native prebuild archives ship the same way on the dedicated,
immutable tag `native-v1` (section 2b); do not modify that release
after staging either. The single universal npm tarball carries
only the catalog pins (`models/catalog.json`, `models/SHA256SUMS`,
`native/catalog.json`) and license texts: no weights, no native
binaries, no platform packages, no install scripts. Nothing is
published to npm by this runbook. Chelsea code: MIT, Copyright
(c) 2026 fox3000foxy (`LICENSE`).

## 1. Verify the staged pins (local, before anything is uploaded)

```sh
cd /home/lsannier/projects/audio/chelsea-core
node scripts/audit-models.cjs        # all five SHA-256/size pins must match
npm run pack:check                   # license/universal/no-.onnx/no-native gate (incl. native catalog)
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

## 2b. Stage the dedicated native-v1 release (immutable)

The five `chelsea-native-<tag>.tar.gz` archives are built
deterministically from the artifacts of one verified
native-distribution run (for 0.1.2: run 50512867211 at
`cafbd227ca6ea5c0f5a02bab14fd46135e5b1b1d`, whose run verification
must pass first) and pinned in `native/catalog.json`. No native
code is recompiled for this step. Create the artifacts dir with
`gh run download 50512867211 --name chelsea-<tag> --dir ...` per
platform (or reuse a local artifacts tree), then:

```sh
node scripts/build-native-assets.cjs --generate-catalog \
  --artifacts-dir <artifacts-dir> --assets-out <assets-out-dir> \
  --catalog-out native/catalog.json \
  --source-run-id 50512867211 \
  --source-sha cafbd227ca6ea5c0f5a02bab14fd46135e5b1b1d
# Rebuild determinism check (must print verification OK):
node scripts/build-native-assets.cjs --verify \
  --artifacts-dir <artifacts-dir> --catalog native/catalog.json \
  --out <assets-out-dir>-verify
diff <assets-out-dir>/SHA256SUMS <assets-out-dir>-verify/SHA256SUMS

# One-time staging of the immutable release (never modify afterwards;
# the publish workflow only verifies these assets and uploads a
# missing one from a hash-verified rebuild):
gh release create native-v1 --repo fox3000foxy/chelsea-core \
  --target <release-commit> --title "native-v1" \
  --notes "Pinned chelsea-core native prebuild archives (chelsea-native-<tag>.tar.gz). SHA-256 pins: native/catalog.json in the npm package. Built deterministically from verified native-distribution artifacts; see scripts/build-native-assets.cjs."
gh release upload native-v1 \
  <assets-out-dir>/chelsea-native-linux-x64-glibc.tar.gz \
  <assets-out-dir>/chelsea-native-linux-arm64-glibc.tar.gz \
  <assets-out-dir>/chelsea-native-darwin-arm64.tar.gz \
  <assets-out-dir>/chelsea-native-win32-x64.tar.gz \
  <assets-out-dir>/chelsea-native-win32-arm64.tar.gz \
  <assets-out-dir>/SHA256SUMS \
  --repo fox3000foxy/chelsea-core
# Verify sizes+digests against native/catalog.json:
gh api repos/fox3000foxy/chelsea-core/releases/tags/native-v1 \
  --jq '.assets[] | [.name, .size, .digest] | @tsv'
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
node -e "const {ChelseaSync, loadBuiltinEmbedding} = require('./lib/index.cjs'); const s = new ChelseaSync(loadBuiltinEmbedding('skye').values); console.log('models:', s.modelsPath); console.log('addon:', s.addonPath); console.log('finite:', s.process(new Float32Array(960)).every(Number.isFinite)); s.close();"
# Expect: download progress on stderr (TTY only), models under
# $XDG_CACHE_HOME/chelsea-core/models-v1/ and the native slot under
# $XDG_CACHE_HOME/chelsea-core/native-v1/<tag>/, finite: true.
# Offline reuse check: repeat with
# CHELSEA_MODELS_BASE_URL=http://127.0.0.1:1/models-v1 and
# CHELSEA_NATIVE_BASE_URL=http://127.0.0.1:1/native-v1
# - it must still succeed without network. The async form
# (Chelsea.create) exercises the same caches in-process.
```

## 5. Publish npm 0.1.2 (deliberate manual step, CI only)

Publishing never happens from a developer machine. The release script
validates the exact commit, creates the annotated tag embedding the
verified source metadata, creates the GitHub release with the same
metadata, and the release published event then triggers the publish
workflow automatically. The publish workflow assembles the single
universal tarball from the CI artifacts of an explicitly selected
native-distribution source run, hash-verifies the rebuilt native
archives against `native/catalog.json` (uploading only a missing
`native-v1` asset, never overwriting one), and publishes the one
`chelsea-core` package via OIDC trusted publishing with no npm token.

Version decision: the existing annotated tag `v0.1.1` (commit
`c60eb02f164dcf8f8ee72090a0f15c8510cfcec5`) and its GitHub release
are immutable and describe the abandoned six-package layout, so
they are never moved, deleted, or republished from this tree. All
six npm `0.1.1` packages are absent from the registry, but
publishing `0.1.1` from the universal tree would mismatch the
tagged source. The universal release therefore uses the new
version `0.1.2` with its own future annotated tag and release; no
`v0.1.2` tag or release is created until the migration and this
version choice are reviewed.

For 0.1.2 the five native prebuilds are reused from successful run
50512867211 at cafbd227ca6ea5c0f5a02bab14fd46135e5b1b1d without
recompilation. `scripts/verify-native-reuse.cjs` (called by both
`scripts/publish-package.sh` and `publish.yml`) fails closed unless
that run is a completed success of the native-distribution workflow
at the claimed source SHA, the source SHA is the release commit or
an ancestor of it, every changed file is in the exact reuse
allowlist for this release, the native input fingerprint over the
actual compile/staging inputs (engine, python, fetch/stage/audit
scripts, models catalog, workflow build segment) is unchanged, and
the release `package.json` satisfies the universal-package
contract. The JavaScript loader under `lib/**` is deliberately
outside the fingerprint: it only downloads and extracts the staged
bytes at runtime, so loader changes cannot alter a compiled
binary, and the native-distribution guard correspondingly skips
the compile matrix for JS-only changes while always running for
actual native changes. Any native input change requires a fresh
native-distribution dispatch at the release commit instead. The
assembled manifest records both `sourceSha`/`sourceRunId` and
`releaseSha` plus the fingerprint. Owner listening validation and
npm OIDC trusted-publisher bootstrap for the single `chelsea-core`
package are still pending at publication-gate time, so no real
publication happens until the owner reviews and explicitly gates
it.

```sh
# Local rehearsal. Creates nothing (no tag, no release, no publish):
bash scripts/publish-package.sh --dry-run --source-run-id 50512867211
npm run pack:check
CHELSEA_MODELS_SILENT=1 node scripts/pack-smoke.cjs   # pack, install and inference rehearsal

# Real release. Requires a clean tree on main at origin/main, the
# explicit verified source run below (or a fresh successful
# native-distribution run at the release commit), the models-v1 and
# native-v1 assets above, and trusted-publishing configuration for
# the single chelsea-core package (see blockers below):
CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package -- --source-run-id 50512867211

# That pushes the annotated tag v0.1.2 (embedding source_run_id,
# source_sha and release_sha) and creates GitHub release v0.1.2 with
# the same metadata. Creating the release triggers Publish Package
# automatically through its release published event: exact-commit
# verification uses the remote peeled tag target (git ls-remote,
# never git fetch --tags, which fails after checkout force-updates
# the local tag ref), native artifacts are reused from the verified
# source run, and no extra manual publish command is needed. A rerun
# after a failed publish skips only an identical registry tarball
# proven by SHA-256; anything else fails closed.
#
# Manual dispatch from main remains for dry-run rehearsal and for
# recovery (for example if a release was created before its tag
# carried the metadata lines). Dispatch from main so the workflow
# file comes from main, and name the existing tag explicitly; the
# tagged tree is checked out and verified, and the tag/release are
# not moved:
gh workflow run publish.yml --ref main -f confirm=dry-run -f dry_run=true -f source_run_id=50512867211
gh workflow run publish.yml --ref main -f confirm=publish -f dry_run=false -f source_run_id=50512867211 -f release_tag=v0.1.2 -f expected_sha=<release-sha>

# Equivalent without gh: GitHub Actions, Publish Package workflow,
# run workflow from main, confirm=publish, dry_run=false,
# release_tag=v0.1.2.
```

There is no direct `npm publish` path for 0.1.2. A local publish
would bypass the exact-commit CI assembly, the tarball audits, and
OIDC trusted publishing.

Then verify a clean install from the published package. The loader
downloads the host native prebuild and the model weights on first
use into the verified per-user cache:

```sh
mkdir -p /tmp/chelsea-clean && cd /tmp/chelsea-clean
npm init -y && npm install chelsea-core@0.1.2
node -e "const {Chelsea, loadBuiltinEmbedding} = require('chelsea-core'); (async () => { const v = await Chelsea.create(loadBuiltinEmbedding('skye').values); console.log(v.modelsPath, v.addonPath, (await v.process(new Float32Array(960))).every(Number.isFinite)); await v.close(); })();"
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
4. **Platform scope (0.1.2)**: one universal package; the five
   desktop prebuilds (linux-x64-glibc, linux-arm64-glibc,
   darwin-arm64, win32-x64, win32-arm64) ship as pinned `native-v1`
   release archives selected by host platform/libc at runtime.
   Their verification scope is the recorded CI pipeline in
   `docs/distribution.md` (build, model-free smoke, staging audit,
   models audit, pack or wheel audit on the native runner). Node
   model-backed inference is locally verified only on Linux x64; no
   listening test or Node inference run is claimed for the other
   four targets until recorded.
5. **Python/Kotlin bindings** keep explicit-paths models (no cache
   download). The 0.1.2 npm publish target is the single Node
   package; Python wheels and Kotlin/Android packaging are
   unchanged by the universal-package migration.
6. **npm trusted publishing (OIDC)**: `publish.yml` uses no npm
   token at all. A trusted publisher must exist on npmjs.com for
   the single `chelsea-core` package, bound to organization
   `fox3000foxy`, repository `chelsea-core`, workflow file
   `publish.yml`, with publish permission and no environment name.
   With npm 11.5.1 or newer the owner can configure it with:

   ```sh
   npm trust github chelsea-core --repo fox3000foxy/chelsea-core --file publish.yml --allow-publish --yes
   ```

   This command needs an interactive npm login with one-time
   passwords and must be run by the account owner; it was not run
   while preparing 0.1.2. If npm refuses to configure trust before
   the first publish exists, use the npmjs.com trusted-publisher
   form for a package the owner controls (or a one-time manual
   publish by the owner), configure trust immediately afterwards,
   and only then run the full workflow. Verify the result with
   `npm trust list chelsea-core` before dispatching
   `confirm=publish`. A dry-run dispatch (`npm publish --dry-run`)
   proves assembly and tarball validity without proving the OIDC
   trust relationship itself.

## Cache / download behaviour reference

- Cache root: `$CHELSEA_CACHE_DIR`, else `$XDG_CACHE_HOME/chelsea-core`,
  else `~/.cache/chelsea-core`; models in `models-v1/` and the native
  slot in `native-v1/<platform-tag>/` beneath it.
- Options: `cacheDir`, `modelBaseUrl`, `downloadModels: false`,
  `nativeBaseUrl`, `nativeTag`, `downloadNative: false`,
  `silent: true`, `onProgress`, `downloadTimeoutMs`, `lockTimeoutMs`
  (env: `CHELSEA_CACHE_DIR`, `CHELSEA_MODELS_BASE_URL`,
  `CHELSEA_DOWNLOAD_MODELS=0`, `CHELSEA_NATIVE_BASE_URL`,
  `CHELSEA_DOWNLOAD_NATIVE=0`, `CHELSEA_MODELS_SILENT=1`).
- Guarantees: size+SHA-256 verification (archive and every extracted
  file), atomic temp+rename with staging-directory publish for the
  native slot, cross-process lock, in-process dedupe, offline reuse,
  corrupt-cache repair, safe extraction (bare regular files only),
  clear unsupported-platform errors before any network, and explicit
  overrides (`options.models` / `$CHELSEA_MODELS`,
  `options.addon` / `$CHELSEA_ADDON`) never downloaded.
