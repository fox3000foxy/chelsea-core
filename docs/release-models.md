# Release runbook — models-v1 assets + npm 0.1.0 (supervisor steps)

Status: code prepared locally, **not committed/pushed/published**.
The five pinned ONNX files ship as GitHub release assets on tag
`models-v1`; the npm tarball carries only the catalog pins
(`models/catalog.json`, `models/SHA256SUMS`) and license texts.
Chelsea code: MIT, Copyright (c) 2026 fox3000foxy (`LICENSE`).

## 1. Verify the staged pins (local, before anything is uploaded)

```sh
cd /home/lsannier/projects/audio/chelsea-core
node scripts/audit-models.cjs        # all five SHA-256/size pins must match
npm run pack:check                   # license/platform/no-.onnx gate
```

If `models/*.onnx` are absent, stage them first (FreeV needs the
verified staged export or `FREEV_ONNX_SRC`; see `scripts/fetch-models.sh`):

```sh
FREEV_ONNX_SRC=/path/to/verified/freev.onnx bash scripts/fetch-models.sh
node scripts/audit-models.cjs
```

## 2. Create the dedicated models release and upload the five assets

Run **after** the code is committed and pushed (the tag points at the
then-current default-branch HEAD). Asset names must match
`models/catalog.json` exactly — the downloader builds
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

## 4. Real-download test (cold cache, must run once the release exists)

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

1. **Real `models-v1` download not yet exercised** — the release does
   not exist yet (by instruction). Step 4 above is the first true
   end-to-end check; the loopback-fixture equivalent passes locally
   (`node scripts/pack-smoke.cjs`).
2. **ORT binary provenance**: the staged `libonnxruntime.so.1`
   (sha256 `6c1585d1…638f`) is the legacy API-21 custom build, not
   the digest-pinned upstream 1.32.0 asset. Full upstream notices
   ship in `ORT-THIRD-PARTY-NOTICES.txt`; the exact bundled-component
   list of the legacy binary is unconfirmed (see
   `THIRD_PARTY_NOTICES.md`). Restaging from `scripts/fetch-deps.sh`
   upstream + re-validating audio closes it.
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
