# Native multiplatform distribution (phase 8; pitch backend phase 10)

Chelsea's native code (`libchelsea`, the Node N-API addon, the JNI
bridge) is built with CMake from `engine/CMakeLists.txt`. This document
records the pinned dependency set, the per-platform build/staging
conventions for Node, Python and Kotlin/Android, and the exact
verification status of every target. **Nothing here is published**:
the npm/PyPI publication gate (`publish.yml`) stays closed until the
license audit in `ROADMAP.md` is resolved (no project license selected;
model-weight rights). No project license is selected by this work.

Key rules preserved throughout phase 8 (amended by phase 10 below):

- The C ABI (`chelsea_*` / `chelsea_audio_*` / `nr_*`) and inference
  behavior are unchanged by phase 8 — verified by identical
  exported-symbol sets and identical test sample counts (91200 at the
  time) across build variants. (Phase 9 later added six additive
  built-in embedding symbols, ABI 1.2, with inference unchanged.
  Phase 10 switched the pitch backend to Signalsmith and added the
  flush()/post-policy behavior described below; the standard
  streaming-finish total is now **91680** = the old 91200 plus one
  documented 480-sample RNNoise flush frame at pitch 0.)
- No model weights are bundled, staged, or packed, and no real
  speaker embeddings either — **with one phase-9 exception**: the
  seven allowlisted built-in `.f32` files (`embeddings/builtins/`,
  SHA-256-pinned, owner-confirmed redistribution; see
  `docs/embeddings.md`) ship as data in the Node/Python packages,
  embedded in `libchelsea`, and installed by CMake. Every other
  embedding/weight file remains forbidden by the audits. Tests/CI
  use synthetic custom-catalog fixtures plus the built-ins, and
  public-model staging only.
- A target that was not built and smoke-tested is marked **CI-only**
  or **Blocked**, never "supported".

## Platform matrix

| Target | Tag (prebuild dir) | ONNX Runtime 1.32.0 asset | Signalsmith pitch (MIT, header-only) | RNNoise | Status (2026-12-19) |
| --- | --- | --- | --- | --- | --- |
| Linux x86_64 glibc | `linux-x64-glibc` | `onnxruntime-linux-x64-1.32.0.tgz` | pinned headers via `fetch-deps.sh`, compiled in | prebuilt `.a` or from source (acoustics differ — see RNNoise note) | **Verified locally** (both build variants below; phase 10) |
| Linux aarch64 glibc | `linux-arm64-glibc` | `onnxruntime-linux-aarch64-1.32.0.tgz` | same pinned headers | from source | **CI-verified** (run 50509781703) |
| macOS arm64 | `darwin-arm64` | `onnxruntime-osx-arm64-1.32.0.tgz` | same pinned headers | from source | **CI-verified** (run 50509781703; `macos-latest` — the `macos-14` label was retired, job cancelled pre-start in run 50506350608) |
| macOS x86_64 | `darwin-x64` | **none — no `osx-x86_64` asset in the 1.32.0 release (404 verified)** | same pinned headers | from source | **Blocked**: needs an ONNX Runtime source build for x86_64 macOS, or a different pinned ORT version; not substituted silently |
| Windows x64 | `win32-x64` | `onnxruntime-win-x64-1.32.0.zip` | same pinned headers | from source (as before) | **CI-verified** (run 50509781703) |
| Windows arm64 | `win32-arm64` | `onnxruntime-win-arm64-1.32.0.zip` | same pinned headers | from source | **CI-verified** (run 50509781703) |
| Android arm64-v8a | _(jniLibs/arm64-v8a)_ | **none — no Android asset in the 1.32.0 release** | same pinned headers (arch-independent; NDK compile verified phase 10) | from source | **Blocked on the Android ORT asset only** (see "Android/Kotlin" below); host-JVM JNI validation only |

Other Android ABIs (armeabi-v7a, x86_64) are not attempted: there is
no pinned ORT input for them either, and arm64-v8a is the only ABI
worth doing first when the blocker clears.

## Pinned dependencies

| Dependency | Pin | Integrity check | License evidence |
| --- | --- | --- | --- |
| ONNX Runtime | **1.32.0** release assets (table below) | asset SHA-256 (GitHub release digests, re-verified on download by `scripts/fetch-deps.sh`) | MIT (`onnxruntime_c_api.h` header notice; see also upstream `ThirdPartyNotices.txt`) |
| pocketfft | commit `4d865cba24359b05b37da4e75aee24498c3b78e7`, single header `pocketfft_hdronly.h` (121769 B) | header SHA-256 `518a95c5…4474` | permissive BSD-style terms in the file header (Max-Planck-Society et al.); retain notices |
| RNNoise | commit `70f1d256acd4b34a572f999a05c87bf00b67730d` (package `0.2-22-g70f1d25`) + generated weights tarball (58 MB) | weights SHA-256 `0a8755f8…b37` (upstream `model_version`, self-verified by `download_model.sh`) | BSD 3-clause (`COPYING`, Xiph/Jean-Marc Valin et al.) |
| Signalsmith Stretch | commit `88061fd4eda56a2353c5d65c74aa3f4ccf76f9da` (in-header version 1.3.2), single header installed flattened | header SHA-256 `1188667959ac19dd40c0a6abbce694e44705615ec4f0e8db8af0f1cfb4c5dea7` (verified by `fetch-deps.sh`) | MIT (`LICENSE.txt` retained in `deps/signalsmith-stretch/`; Geraint Luff / Signalsmith Audio Ltd) |
| Signalsmith Linear | tag **0.6.6** = commit `7bb1c8f36794d6980080ce817c91f8da8fe56a66` (upstream Stretch FetchContent pin), headers installed flattened | stft `20f3695b…623462b`, fft `fb55f69a…6516a`, approx `bf6f7031…515bd`, linear `bf0d23a3…9502b` (all verified by `fetch-deps.sh`) | MIT (`LICENSE.txt` retained in `deps/signalsmith-linear/`; Signalsmith Audio) |
| libsndfile / libsamplerate | system, CLI (`chelsea-cli`) only | distro package | LGPL-2.1+ / BSD respectively; CLI-only, confirm before any release that ships the CLI |
| Model weights `.onnx` | five pinned files in `models/catalog.json` (0.1.0 models-v1) | per-file SHA-256 pins (`scripts/audit-models.cjs`; shipped catalog verified by prepack audit) | **GitHub release `models-v1` assets, NOT in npm** (kiarina conversions + verified FreeV export; licenses in `models/LICENSES.md`, evidence in `docs/model-audit.md`). First-use download into the per-user cache (`lib/models.cjs`); stage reproducibly with `scripts/fetch-models.sh`; Vocos/CREPE and the undocumented phase-3 DiT/GTM variant are excluded |
| Embeddings `.f32`/`.npy` | seven built-ins (phase 9) | per-file SHA-256 pins in `docs/embeddings.md` | Only the seven allowlisted built-ins ship (owner-confirmed); all other embedding files never bundled (see `docs/embeddings.md`) |

ONNX Runtime 1.32.0 asset digests (SHA-256):

| Asset | SHA-256 |
| --- | --- |
| `onnxruntime-linux-x64-1.32.0.tgz` | `bb169b7e374731730d2ae406fb39de7be4b315f413a9132efe896261c31bb503` |
| `onnxruntime-linux-aarch64-1.32.0.tgz` | `81a46251dd90da4122f4b9ceb4433f836fbc79ee1eddffca7c09033af81a1939` |
| `onnxruntime-osx-arm64-1.32.0.tgz` | `8ddca23f532b9d4fbb279ba9b08dab6c0ac94fdc9aec2eb44a1db7049216c043` |
| `onnxruntime-win-x64-1.32.0.zip` | `aaa1d04fcf86bd31e84b90bc0cbde80e632bd0720dcc5d8ba05c4fe45c09d127` |
| `onnxruntime-win-arm64-1.32.0.zip` | `5eacf4eb3bee0cc99e280ddef563c90c561de61b1e08809fe648922326e3ce50` |

### Provenance finding: local `ort132` ≠ upstream 1.32.0

The pre-existing local tree `engine/deps/ort132` (a gitignored symlink
to another checkout on the dev host) is **not** byte-identical to the
upstream 1.32.0 release: `libonnxruntime.so.1.32.0` has the same size
(34,824,680 B) but a different SHA-256, and its headers declare
`ORT_API_VERSION 21` versus upstream's `32`. Its provenance is
undocumented. Phase 8 therefore verified a second, fully pinned
build against the upstream tarball (digest-verified download,
`scripts/fetch-deps.sh`): identical exported symbols, identical
91200-sample parity results at the time (91680 since phase 10 adds
the flush frame). **Recommendation:** treat the fetched
upstream tree as the reproducible reference; keep the legacy local
tree only as a dev convenience. This is recorded here rather than
silently swapped, because the two ONNX Runtime builds are not the
same artifact.

Enforcement (2026-12-19 CI fix): `scripts/fetch-deps.sh` now checks
`ORT_API_VERSION` in any pre-existing `ort132` tree — the pinned
upstream 1.32.0 header declares **32**, the legacy local tree
declares **21** (its `libonnxruntime.so.1.32.0` SHA-256 is
`6c1585d1…638f` vs upstream `4213d6d8…52fc`, same 34,824,680 B). A
mismatch prints a loud provenance WARNING, and with
`CHELSEA_REQUIRE_PINNED_ORT=1` (set by both CI workflows) it refuses
the tree. CI always uses a fresh `--dest`, so it always builds
against the digest-verified upstream asset; the legacy tree remains
a local-dev exception only and must never be described as pinned.
Audio-parity scope: the upstream-vs-legacy comparison above
covers symbols/sample counts and RNNoise-from-source vs legacy-`.a`
builds differ acoustically (see RNNoise note) — CI's Linux artifact
is therefore the upstream-ORT + from-source-RNNoise variant, not a
bit-identical reproduction of the legacy local build.

## Reproducible build (any platform with a toolchain)

Bounded, disk-backed, no system-package installation by the scripts
themselves (a C++ toolchain and CMake via your OS tooling; Signalsmith
headers are fetched pinned by `fetch-deps.sh` — no system pitch-shifter
package is needed any more):

```sh
export TMPDIR=/path/to/disk-tmp        # keep build dirs off tmpfs
bash scripts/fetch-deps.sh --tag linux-x64-glibc   # verifies every pin; writes engine/deps/

cmake -S engine -B "$TMPDIR/chelsea-build" -DCMAKE_BUILD_TYPE=Release \
      -DCHELSEA_RNNOISE_FROM_SOURCE=ON \
      -DCHELSEA_BUILD_NODE=ON -DCHELSEA_BUILD_JNI=ON -DCHELSEA_BUILD_CLI=OFF \
      -DNODE_ROOT="$(dirname "$(dirname "$(command -v node)")")"
cmake --build "$TMPDIR/chelsea-build" -j2 \
      --target chelsea chelsea_node chelsea_jni \
               test_istft_synthetic test_audio_dsp test_embedding_catalog test_registry
cmake --install "$TMPDIR/chelsea-build" --prefix "$TMPDIR/chelsea-install"
bash scripts/stage-prebuild.sh --build-dir "$TMPDIR/chelsea-install" \
      --tag linux-x64-glibc --ort-root "$TMPDIR/chelsea-install" \
      --python-native python/chelsea_core/_native
node scripts/audit-artifacts.cjs prebuilds/linux-x64-glibc python/chelsea_core/_native
```

Notes:

- `ORT_ROOT`, `RNNOISE_ROOT`, `POCKETFFT_ROOT`, `NODE_ROOT`,
  `SIGNALSMITH_STRETCH_ROOT` and `SIGNALSMITH_LINEAR_ROOT` are CMake
  cache variables; `fetch-deps.sh --dest` can place the trees outside
  the source checkout (CI does). `CHELSEA_SM_SMALL1024` (default ON)
  selects the Signalsmith 1024/256 preset; OFF uses `presetDefault`.
- RNNoise from source needs the generated `src/rnnoise_data.c`
  (from the sha-verified weights tarball); the legacy prebuilt
  `librnnoise.a` path still works on Linux x86_64 when present
  (`-DCHELSEA_RNNOISE_FROM_SOURCE=OFF`, the default when the archive
  exists). **The two variants do not sound identical** — see the
  RNNoise reproducibility note below. Symbols and sample counts are
  identical; acoustics are not. Phase 10 did not change either weight
  set or the selection logic.
- `chelsea-cli` is OFF for distribution builds: it needs system
  `libsndfile` development files (absent on the dev host) and is not
  part of any staged artifact.
- Stage from a **`cmake --install` tree**, not the build tree: only
  the installed `libchelsea` carries the relocatable `$ORIGIN`
  (Linux) / `@loader_path` (macOS) RUNPATH. The stage script warns
  when it detects an absolute RUNPATH in a staged Linux library.
- Stage with `-j2` and disk `TMPDIR` (phase 5 memory audit).

## Artifact staging, audit and checksums

`scripts/stage-prebuild.sh --build-dir <build-or-install> --tag <tag>`
copies only reviewed runtime files into `prebuilds/<tag>/`
(dereferencing symlinks), then audits and writes `SHA256SUMS`:

- Linux: `chelsea_node.node`, `libchelsea.so.2`,
  `libonnxruntime.so.1`, `libonnxruntime_providers_shared.so`
- macOS: `chelsea_node.node`, `libchelsea.dylib`,
  `libonnxruntime.dylib`, providers `.dylib` companions
- Windows: `chelsea_node.node`, `chelsea.dll`, `onnxruntime.dll`,
  `onnxruntime_providers_shared.dll`

Signalsmith pitch shifting is header-only and compiled into
`libchelsea` (phase 10) — there is no companion pitch library to
stage, unlike the pre-phase-10 system Rubber Band dependency. The
MIT notices are retained in the fetched `deps/signalsmith-*/`
trees and attributed in `CREDITS.md`.

`scripts/audit-artifacts.cjs` (pure Node, works on every OS) rejects
weights/embeddings/caches/symlinks/private-looking names in a staged
tree and verifies (or with `--write-sums`, writes) `SHA256SUMS`.
Verify a downloaded tree with:

```sh
node scripts/audit-artifacts.cjs prebuilds/<tag>   # also prints per-file sha256
```

`scripts/prepack-audit.cjs` (run automatically by `npm pack`) applies
the same rules per prebuild slot, so a stray platform file or a
weight can never enter the tarball silently.

## Models distribution (models-v1, phase 12)

The npm tarball contains **zero `.onnx` files** (~17 MB): the previous
220 MB bundled tarball failed `npm publish` with HTTP 413. Instead the
tarball ships `models/catalog.json` (pins + `download` block),
`models/SHA256SUMS`, and the license texts (`models/LICENSES.md`,
`models/licenses/`), while the five pinned files are assets of the
dedicated GitHub release tag **`models-v1`** on
`fox3000foxy/chelsea-core`. Exact supervisor commands (create/upload/
verify/publish) are in [`release-models.md`](release-models.md).

Runtime resolution in `lib/index.cjs`/`lib/models.cjs` (Node only;
Python/Kotlin keep explicit paths):

1. explicit override (`options.models` / positional / `$CHELSEA_MODELS`)
   — used as-is, never downloaded or hash-checked;
2. staged development tree `<package>/models/` at pinned sizes
   (local checkouts only; absent from the npm tarball);
3. verified cache `$CHELSEA_CACHE_DIR`, else
   `$XDG_CACHE_HOME/chelsea-core`, else `~/.cache/chelsea-core`
   (`models-v1/` subdir) — full size+SHA-256 verification, offline reuse;
4. first-use download from
   `https://github.com/fox3000foxy/chelsea-core/releases/download/models-v1/<file>`
   (overridable via `options.modelBaseUrl` / `$CHELSEA_MODELS_BASE_URL`):
   streamed to a temp file, hash-verified, atomically renamed;
   cross-process lock + in-process dedupe; corrupt entries repaired.

`Chelsea.create` downloads in-process; `ChelseaSync` uses a warm cache
inline or a bounded child process (`lib/download-models.cjs`).
Progress is a tqdm-like stderr bar (TTY only) with `silent` /
`$CHELSEA_MODELS_SILENT` suppression and an `onProgress` callback;
`downloadModels: false` / `$CHELSEA_DOWNLOAD_MODELS=0` forbids network
with an actionable error. The prepack audit fails if any `.onnx` would
enter the tarball or if the shipped catalog pins drift from the
approved models-v1 set.

## Node loading (`chelsea-core`)

`lib/index.cjs` (via `lib/native.cjs`) resolves (first wins,
explicit overrides must exist and are used exactly as given, with
no download): `$CHELSEA_ADDON` / `options.addon`, then the verified
cache slot (`<cache>/native-v1/<tag>/`, fully size+SHA-256 checked,
offline reuse), then the dev-checkout slots
`prebuilds/linux-<arch>-glibc/`, `prebuilds/linux-<arch>-musl/`,
`prebuilds/<platform>-<arch>/`, `prebuilds/chelsea_node.node`,
`build/Release/...`, and the package root. When none of those
exists, `Chelsea.create` (async, in-process) and `ChelseaSync`
(bounded child process, `lib/download-native.cjs`) download the
pinned `chelsea-native-<tag>.tar.gz` archive from the dedicated
GitHub release `native-v1`, verify its size+SHA-256 against
`native/catalog.json`, safely extract it (bare regular files only;
traversal, symlinks, unexpected or duplicate entries, and pin
mismatches all fail closed), byte-verify every extracted file,
and atomically publish the slot under the same cross-process lock
pattern as the model cache. Resolution is always filtered to the
host platform/libc (`process.platform`/`process.arch` plus libc
detection), so another platform's binary can never load;
unsupported hosts (macOS x64, Linux musl, and others) fail before
any network access with an error naming the supported tags.

For 0.1.2 the npm layout is one universal `chelsea-core` package
for every host: no `os`/`cpu`/`libc` restriction, no
`optionalDependencies`, no platform packages, no install scripts,
and no native binaries in the tarball (130 kB). The five audited
prebuild slots (roughly 315 MB unpacked in total, the darwin slot
alone 152 MB including three identical ONNX Runtime dylib copies)
ship as the five pinned `native-v1` GitHub release archives
(about 20 MB to 68 MB compressed each) instead, which keeps the
npm payload far below the registry limit that previously rejected
the 220 MB model tarball with HTTP 413. `scripts/assemble-release.cjs`
enforces that contract and audits every slot and the single
tarball; `scripts/build-native-assets.cjs` rebuilds the archives
deterministically from verified CI artifacts and generates or
verifies the catalog pins. The publish workflow is the only
assembly path used for releases.

Darwin staging correction (0.1.1): `scripts/stage-prebuild.sh` now
also stages `libchelsea.2.dylib` next to `libchelsea.dylib`. Both the
Mach-O install name of libchelsea and the dependency recorded in
`chelsea_node.node` are `@rpath/libchelsea.2.dylib`, so the versioned
filename must exist in the slot for dyld to resolve the addon. The
file is a byte-identical copy; no code or acoustics change. The Node
addon needs its companions (`libchelsea`, ONNX Runtime) in the same
directory: `$ORIGIN` RUNPATH on Linux, `@loader_path` on macOS,
same-directory DLL search on Windows.

## Python loading and platform wheels

`chelsea_core._core` resolves (phase 8): `$CHELSEA_LIB`, bundled
`chelsea_core/_native/` (platform wheel), package directory, then
the source-tree `prebuilds/<host-tag>[-glibc|-musl]/` slots, then
the loader search path with platform-correct filenames
(`libchelsea.so.2`, `libchelsea.dylib`, `chelsea.dll`); on Windows
the library's own directory is registered with
`os.add_dll_directory` so its ONNX Runtime companion loads. (Pitch
shifting needs no companion DLL since phase 10.) The legacy Linux
x64 glibc layout is just the
`linux-x64-glibc` case of the same rule.

Wheels: the default build remains pure (`py3-none-any`, no natives,
`pip wheel --no-build-isolation` with the system Python). After
staging natives into `python/chelsea_core/_native/`, building with
`CHELSEA_WHEEL_PLAT_NAME=linux_x86_64` (see `python/setup.py`)
produces `chelsea_core-0.1.0-py3-none-linux_x86_64.whl` bundling the
`.so` companions. Verified locally end-to-end (install from the
wheel to a clean target, inference through the bundled library,
ABI `0x00010100`). Publishing platform wheels stays gated.

## Android / Kotlin (JNI packaging where feasible)

`engine/kotlin/` ships the Kotlin binding (`ChelseaAudio.kt`,
`EmbeddingCatalog.kt`) over `libchelsea_jni.so`
(`JNI_ChelseaAudio.cpp`, `-DCHELSEA_BUILD_JNI=ON`; on Android the
build uses the NDK sysroot `jni.h`). A packaging skeleton for an
AAR (`engine/kotlin/android/build.gradle.kts`, arm64-v8a,
`System.loadLibrary("chelsea_jni")`, companions staged under
`jniLibs/arm64-v8a/`) is provided, **untested on Android**.

Exact local blocker evidence — phase 8 (2026-12-19): configuring with
the NDK 27.1 toolchain failed at the Rubber Band lookup, and
`scripts/fetch-deps.sh --tag android-arm64` exits 1 because the ONNX
Runtime 1.32.0 release has no Android asset.

Phase 10 update (2026-12-19): with Rubber Band removed, the NDK
configure (`-DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-26`,
RNNoise from source) now **succeeds**, and all sources — including
the Signalsmith headers and RNNoise — compile for arm64-v8a. The
link then fails only on the desktop ONNX Runtime:
`ld.lld: error: …/deps/ort132/lib/libonnxruntime.so is incompatible
with aarch64linux`. So the sole remaining Android blocker is (1) an
Android ONNX Runtime 1.32 `.so` set (AAR or source build), then
(2) a device/emulator run. The Kotlin sources compile and the JNI
bridge passes the host-JVM harness (`ChelseaHostMain`, PASS 91680
since phase 10) against desktop `libchelsea_jni` — that is desktop
validation, **not** an Android build. No APK/AAB is claimed.

## Pitch backend: Signalsmith (phase 10 adoption)

**Owner decision (2026-12-19):** the project owner listened to the
Record17 Skye +7 comparisons (Rubber Band vs Signalsmith variants,
private audio used locally only, never added to this repo) and
explicitly judged Signalsmith better. Signalsmith Stretch is
therefore the default — and only — pitch backend, replacing the
system Rubber Band dependency entirely (build, staging, CI and docs).
Acoustic approval scope: that +7 Skye listening judgment, at the
validated settings integrated here (plain transpose, tonality limit
8000 Hz, no formant compensation, deterministic seed 42), together
with the flush tail drain and the measured post-RNNoise policy below.
It is not a blanket approval of Signalsmith at other settings/shifts:
formants shift with pitch under the plain wiring (the known cost vs
Rubber Band, whose upward formant preservation no tested Signalsmith
wiring matched — phase9-integration report), and upward formant-mode
experiments distorted/collapsed in level and were rejected.

Configuration adopted (validated in the phase9-integration scratch
build, re-verified on this tree in phase 10):

- **Preset:** low-latency `configure(1, 1024, 256, false)` by default
  (`CHELSEA_SM_SMALL1024=ON`; seek/prime 1024 samples @22050 ≈ 46 ms),
  with `presetDefault` (prime 2646 ≈ 120 ms) available via
  `CHELSEA_SM_SMALL1024=OFF`. Isolated regression checks on this tree
  (both presets): exact sample counts (out == in) for shifts
  0/±3/±7/±12, short streams (100–3000), chunk sizes 256/960/1024
  (bit-identical), dynamic pitch (±6 sine and 0/+7/−7/0 steps),
  abrupt full-level burst end (tail recovered to the last sample),
  and a 120 s stream — all finite, all exact. No 1024-specific
  regression was found; 1024 also reproduced the owner-listened
  "optimise" Record17 file bit-identically (see phase 10 validation).
- **flush():** `chelsea_audio_finish` drains once after the 60 zero
  frames: Signalsmith tail (exact-count contract above) → 48 kHz
  upsample → post-RNNoise → RNNoise remainder frame → gate. At pitch
  0 the pitch stage is bypassed and flush appends exactly one
  480-sample frame in the standard scenario (91200 → 91680; the
  preceding samples are bit-identical — see zero-pitch parity below).
- **Measured post-RNNoise policy (default ON):** requested post
  strength is scaled by `post_policy_scale(|correction|)` = 1.0 for
  |st| ≤ 3, linear to 0.25 at |st| = 12 (adaptive uses |correction|).
  Fitted in phase 9 because full-strength post nearly silences
  strongly up-shifted Signalsmith output (retained RMS 0.01 at +12
  → 0.75 with the policy). This changes output vs the pre-phase-10
  fixed-strength behavior for |shift| > 3 and adaptive runs; it is
  part of the adopted configuration, and C++ callers can disable it
  (`AudioPipeline::auto_post_policy = false`). There is no C ABI
  toggle for it.

## RNNoise reproducibility (unresolved platform difference)

Phase 9 established, and phase 10 re-verified on the final tree:

- The pinned RNNoise sources are byte-identical between the legacy
  tree and a fresh fetch; builds from either tree (−O0/−O2, AVX2,
  `-march=native`) are mutually bit-identical — but **none of them
  matches the legacy prebuilt `.a`** shipped in the dev tree
  (isolated-processor speech RMSΔ 1.36% of signal, max |Δ| 0.011;
  silence identical). Object inspection shows the legacy archive was
  built from a different generated weights file (int8 GRU path; only
  3 `*_float` arrays vs 10), which is not present as source in
  either tree.
- Consequence for the full pipeline at pitch 0: the legacy-`.a`
  build's first 213600 samples are **bit-identical to Phase 7**
  (plus the 480-sample flush tail); a from-source build differs by
  37.4% RMS over the same prefix (re-measured phase 10: 314.5 vs ref
  RMS 839.8). Platforms that must build RNNoise from source
  (Windows/macOS/Android, and any fresh checkout without the legacy
  archive) therefore get the fetched-weights acoustics, not the
  legacy Linux acoustics. This is **unresolved**: exact legacy
  acoustics require the legacy `.a` (Linux x86_64 dev artifact), or
  recovery of its generated weights source.
- Phase 10 changed **no RNNoise weights and no selection logic**:
  the default remains "prebuilt `.a` when present, else from
  source", exactly as in phase 8. The difference is documented here
  rather than silently unified in either direction.

## Dependency licensing

Facts (not legal advice):

- Signalsmith Stretch (1.3.2 @ `88061fd4…`) and Signalsmith Linear
  (0.6.6 @ `7bb1c8f3…`) are **MIT** (copyright notices retained in
  each fetched tree's `LICENSE.txt` and in `CREDITS.md`). They are
  the only pitch-shifting code linked into `libchelsea` since phase
  10; the former Rubber Band (GPL-2.0-or-later) system dependency is
  gone from the build, staging scripts, CI installs and loaders —
  this removes the GPL-linkage blocker recorded in phases ≤9.
- Chelsea still has **no project license selected**, and
  `package.json`/`pyproject.toml` deliberately declare none; the
  template MIT text covers only template-derived files
  (`THIRD_PARTY_NOTICES.md`, `CREDITS.md`). Everything else pinned is
  redistributable with notices retained (ONNX Runtime MIT;
  pocketfft BSD-style; RNNoise BSD 3-clause; libsamplerate BSD), and
  model weights remain unbundled. The seven built-in embeddings ship
  from phase 9 on the owner's explicit redistribution confirmation
  (no license name asserted — see `docs/embeddings.md`);
  Fortune/Beatrice-class assets stay excluded.

Until the project license and model-weight rights are resolved,
distribution artifacts are local/CI inspection builds only
(`publish.yml` fails closed).

## CI

`.github/workflows/native-distribution.yml` builds the five desktop
targets above natively on GitHub runners (`fetch-deps.sh` →
configure → build → model-free smoke → install → stage → audit →
stage models from the `models-v1` release → `npm pack` → platform
wheel (audited by `scripts/audit-wheel.py`: no weights, `.f32` only
the seven pinned built-ins) → upload `prebuilds/<tag>/` + tarball +
wheel, retention 14 days; desktop jobs build the Node/Python
artifacts only — JNI is OFF there so Windows/macOS runners need no
JDK). The Android job is a diagnostic
with an explicit `unsupported-blocked` job output: it passes only
when the documented ORT-Android blocker reproduces exactly, and any
other failure fails the job and the summary (no `continue-on-error`,
uploads nothing). `.github/workflows/test-battery.yml`'s native job
fetches the pinned deps the same way and downloads the five
`models-v1` release assets via `scripts/fetch-models.sh` (the unset
`CHELSEA_TEST_MODELS` repository variable that failed run
50506350554 is no longer required). A green CI run makes a target
*CI-verified*; the docs matrix above is updated only with recorded
results — phase 8's local Linux x86_64 verification does not
transfer to other rows. Recorded result (2026-12-19): runs
**50509781703** (native distribution, all five desktop jobs +
summary green; Android diagnostic `unsupported-blocked`) and
**50509781686** (test battery, incl. model-backed native tests)
both passed on commit `159ca07`. "CI-verified" here means the
build → smoke → stage/audit → models → pack → wheel pipeline
passed on that runner; it does not claim listening tests or Node
inference runs on Windows/macOS/Linux-arm64 (the model-backed Node
suite runs on Linux x64 in the test battery).

Release assembly (0.1.2, universal single package):
`scripts/publish-package.sh` creates the annotated `v<version>` tag
and the GitHub release, and the release published event triggers
`.github/workflows/publish.yml` automatically (manual dispatch
remains for dry-run rehearsal and recovery; there is no separate
dry-run workflow). In publish mode the workflow verifies that tag
`v<version>` points at the dispatched release commit, verifies the
explicitly selected native-distribution source run with
`scripts/verify-native-reuse.cjs` (correct workflow, completed
success, source SHA is the release commit or an ancestor of it,
exact changed-file allowlist, unchanged native input fingerprint
over actual compile/staging inputs, universal-package contract),
downloads its five `chelsea-<tag>` artifacts, rebuilds the five
native archives and hash-checks them against `native/catalog.json`
(uploading only a missing asset, never overwriting the immutable
`native-v1` release), and runs
`scripts/assemble-release.cjs --artifacts-dir artifacts` to pack
and audit the one tarball. The manifest records both source and
release SHAs. For 0.1.2 the source run is 50512867211 at
`cafbd227ca6ea5c0f5a02bab14fd46135e5b1b1d`; the five prebuilds are
reused without recompilation, and any native input change fails
closed and requires a fresh native-distribution dispatch. It then
publishes the single `chelsea-core` package via npm OIDC trusted
publishing (no `NODE_AUTH_TOKEN` anywhere in the workflow).
`dry_run=true` with `confirm=dry-run` runs the identical assembly
and audit plus `npm publish --dry-run`, and publishes nothing.
`scripts/publish-package.sh --dry-run --source-run-id 50512867211`
rehearses the local half of this flow (clean tree, contract, pack
audit, duplicate tag, already-published, models-v1/native-v1 asset
and verified-reuse checks) without creating a tag or release. The
native-distribution push and PR paths list native inputs only
(`lib/**` JS loader changes are excluded: they cannot change a
compiled binary), and its guard job skips the compile matrix for
packaging-only and JS-only diffs while always running for actual
native changes.

## Phase 8 local validation (2026-12-19, this host)

Host: Linux x86_64, gcc 14.2, CMake 3.31.6, Node v26, Python 3.12
venv + `/usr/bin/python3` 3.13. Builds bounded (`-j2`, disk TMPDIR
under `/partitions/donnees/builds/chelsea-core/tmp/opencode`), no
system packages installed, nothing published/committed.

| Check | Result |
| --- | --- |
| `fetch-deps.sh --tag linux-x64-glibc` (pocketfft / rnnoise+model / ORT tgz) | PASS — all SHA-256 pins verified |
| Build B (upstream ORT 1.32 headers/lib + RNNoise from source): `test_istft_synthetic`, `test_audio_dsp`, `test_embedding_catalog`, `smoke`, `test_registry` | PASS (`test_registry` PASS 91200) |
| Build A (legacy local `ort132` symlink tree + prebuilt RNNoise), same tests | PASS (identical results) |
| Exported `chelsea_*`/`nr_*` symbols A vs B vs prior prebuild | identical (47 symbols, same sorted hash; no `voracle`) |
| Install tree RUNPATH (`libchelsea`, `chelsea_node.node`, `libchelsea_jni.so`) | `$ORIGIN` (the Node/JNI `INSTALL_RPATH` bug found by the install check is fixed) |
| Staged prebuild (from install tree) + `audit-artifacts.cjs` | PASS; `SHA256SUMS` written, verifies |
| `npm test` (staged B prebuild, `CHELSEA_TEST_MODELS` set) | 50/50 PASS |
| Python `unittest discover` (default discovery, B prebuild) | 73/73 PASS (incl. 7 new loader tests); legacy `test_parity.py` PASS 91200 |
| Pure wheel `py3-none-any` (no natives) | PASS |
| Platform wheel `py3-none-linux_x86_64` (bundled `_native/`) + clean-target install + inference | PASS (ABI 0x00010100) |
| JNI host-JVM harness (`ChelseaHostMain`, desktop JVM, build B) | PASS 91200 (host validation only, not Android) |
| Android NDK configure (arm64-v8a) | FAILS as documented: Rubber Band not found for target |
| `fetch-deps.sh --tag android-arm64` / `--tag darwin-x64` | FAILS as documented: no upstream 1.32.0 asset |
| `npm run pack:check`, dry-run pack, `scripts/pack-smoke.cjs` | PASS (17 files audited; offline install + installed-package inference from the tarball OK) |

Not tested locally (no toolchain/host): Windows x64/arm64, macOS
arm64/x64, Linux arm64 native builds — see CI matrix; any status
change requires a recorded green CI run.

## Phase 10 local validation (2026-12-19, this host)

Host: Linux x86_64, gcc 14.2, CMake 3.31.6, Node v26, Python 3.12,
Kotlin embeddable 2.2.10 (Gradle cache). Builds bounded (`-j2`, disk
TMPDIR under `/partitions/donnees/builds/chelsea-core/tmp/opencode`),
public-model staging only, no system packages installed, nothing
published/committed. Private Record17 audio was used for local
inference only and is **not** in this repo.

| Check | Result |
| --- | --- |
| `fetch-deps.sh` Signalsmith section (fresh clone into a scratch dest) | PASS — pinned commits checked out, all five header SHA-256s verified, flattened trees byte-identical to the vendored validated headers, MIT `LICENSE.txt` retained |
| Release build (default preset 1024/256, Node + JNI, legacy RNNoise `.a`): `test_istft_synthetic`, `test_audio_dsp`, `test_embedding_catalog`, `smoke`, `test_registry` | PASS (`test_registry` PASS **91680** = 91200 + documented 480 flush frame; catalog 112 checks) |
| `presetDefault` variant (`CHELSEA_SM_SMALL1024=OFF`) build + `test_registry` | PASS 91680 (pitch 0 bypasses pitch stage, as expected) |
| From-source RNNoise build (`CHELSEA_RNNOISE_FROM_SOURCE=ON`) + `test_registry` | PASS 91680; pitch-0 acoustics differ from Phase 7 (see RNNoise note) |
| `ldd libchelsea.so` | no `librubberband` (Signalsmith compiled in) |
| Zero-pitch parity (LibriSpeech CC BY 4.0, Skye built-in, pcm16 WAV): default & preset & phase9-scratch libs | first 213600 samples **bit-identical to Phase 7** (`skye_python.wav`, sha256 `ea165c2b…`); +480 zero tail samples (total 214080) — all three libs identical |
| Isolated pitch harness (main-tree header, both presets) | exact counts out==in for 0/±3/±7/±12, shorts 100–3000, chunk 256/960/1024 bit-identical, dynamic ±6 sine + steps, abrupt burst, 120 s — all finite (1024 prime 1024 vs preset 2646) |
| Pipeline abrupt (1.25 s full-level cut, +7) and long (28 s looped LibriSpeech, +7) | finite, counts: abrupt 102720 samples; long 1390080 samples |
| **Record17 inference (local only)**: seed-vc `source.wav` → Skye built-in, +7, post policy on | default 1024/256 output **bit-identical** to the owner-listened `Record17-Skye-Signalsmith-optimise-p7.wav` (sha256 `5cd0924e…`); presetDefault output bit-identical to `Record17-Skye-Signalsmith-p7.wav` (`c7001d35…`) — main-tree transcription reproduces both validated scratch renders exactly |
| Python `unittest discover` (80 tests, incl. native parity vs direct frame API) | PASS; legacy `test_parity.py` PASS 91680 |
| Node `npm test` (55/55) + legacy `engine/node` smokes | PASS; both smokes PASS 91680 |
| Kotlin compile (embeddable 2.2.10) + `EmbeddingCatalogHostTest` + JNI `ChelseaHostMain` (host JVM) | PASS (JNI PASS 91680 incl. built-in scenario; host validation only, not Android) |
| Android NDK configure + build (arm64-v8a) | configure PASS; compile PASS (Signalsmith + RNNoise from source); link fails only on desktop ORT `.so` ("incompatible with aarch64linux") — Android ORT asset is the sole remaining blocker |
| Staged prebuild (install tree, incl. `_native/`) + `audit-artifacts.cjs` + `prepack-audit.cjs` (`pack:check`, dry-run pack) | PASS (25 files; no Rubber Band entries remain in the allowed sets; staged `libchelsea.so.2` has no `librubberband` dependency) |
| `pack:smoke` with models (offline tarball install + inference) | PASS |
| Platform wheel `py3-none-linux_x86_64` + clean-target install + Record17 +7 inference | PASS — output bit-identical to the 1024 default above (`5cd0924e…`) |

Not tested locally: Windows/macOS/Linux-arm64 builds (CI-only),
Android device/emulator run, `chelsea-cli` (needs absent
`libsndfile` dev files, as before), quiet-host RTF numbers, and any
listening beyond the owner's Record17 +7 judgment recorded above.
