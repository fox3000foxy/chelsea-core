# Release runbook — models-v1 assets + npm 0.1.0 (supervisor steps)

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

If `models/*.onnx` are absent, stage them first — all five download
from the `models-v1` release, SHA-256-verified against the catalog
pins (including `freev.onnx`; the old local-only `FREEV_ONNX_SRC`
staging requirement is gone, though the override is still honoured
when explicitly set):

```sh
bash scripts/fetch-models.sh
node scripts/audit-models.cjs
```

## 2. Create the dedicated models release and upload the five assets

**Already done (2026-12-19) — do not re-run.** The commands below are
kept as the historical record of how the release was created. Asset
names match `models/catalog.json` exactly — the downloader builds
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
# — it must still succeed without network.
```

## 5. Publish npm (deliberate manual step)

```sh
npm run pack:check
npm pack --dry-run   # eyeball: 37 files, ZERO .onnx, ~17 MB
CHELSEA_MODELS_SILENT=1 node scripts/pack-smoke.cjs   # full local rehearsal (optional, needs staged models/)

# Option A — tag + workflow (workflow_dispatch, confirm=publish):
CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package

# Option B — direct publish (same preconditions):
npm publish --access public
```

Then verify a clean install:

```sh
mkdir -p /tmp/chelsea-clean && cd /tmp/chelsea-clean
npm init -y && npm install chelsea-core
node -e "const {Chelsea, loadBuiltinEmbedding} = require('chelsea-core'); (async () => { const v = await Chelsea.create(loadBuiltinEmbedding('skye').values); console.log(v.modelsPath, (await v.process(new Float32Array(960))).every(Number.isFinite)); await v.close(); })();"
```

## Remaining blockers / known gaps (decide before or at publish)

1. **Real `models-v1` download**: resolved — the release exists and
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
   pitch-0 RMSΔ) — validated Linux acoustics use the legacy archive;
   unresolved (see `docs/distribution.md`).
4. **Platform scope**: npm metadata is linux/x64/glibc only (verified
   prebuild). Other platforms build from source; no prebuilds claimed.
5. **Python/Kotlin bindings** keep explicit-paths models (no cache
   download) — the 0.1.0 npm publish target is the Node package.
6. **npm account readiness**: `npm whoami` / trusted-publishing (OIDC)
   configuration for `fox3000foxy/chelsea-core` must be in place
   before step 5 (`publish.yml` needs repo config or `NPM_TOKEN`).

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
