# Chelsea Core

A modular voice conversion runtime intended to make real-time voice conversion easier to integrate into other applications.

Chelsea Core originates from the legacy MeanVC2-based engine previously used by [Voracle](https://github.com/fox3000foxy/Voracle).

**Chelsea Core is not the engine currently used by Voracle.** Voracle now uses Beatrice v2.

The goal is to provide a reusable streaming inference and audio processing library, with a stable C API, language bindings and interchangeable model backends and vocoders. MeanVC2 and Vocos are the initial architecture; FreeV and other backends are future integration targets, not verified features of this import.

## Status

Early development. The engine has been renamed Voracle → Chelsea (project, `libchelsea`, C ABI `chelsea_*`/`chelsea_audio_*`, headers `chelsea.h`/`chelsea_audio.h`/`chelsea_nr.h`, `chelsea-cli`, `chelsea_node.node`, Node `Chelsea` class, CMake options `CHELSEA_BUILD_*`, env vars `CHELSEA_START_BLOCK`/`CHELSEA_CROSSFADE_MS`, C++ namespace `chelsea::`); inference/DSP behavior is unchanged (see validation below). Phase 2 stabilized the C ABI as **versioned ABI v1** (`CHELSEA_ABI_VERSION_*` / `chelsea_abi_version()`), documented ownership/error/lifecycle/thread-safety contracts in the headers, and added a per-handle **embedding registry** (`register/exists/count/list/get/selected/select/remove`) with dimension + finite-value validation, plus Python (ctypes) and Kotlin/JNI bindings with the same semantics (see "C ABI" and "Bindings" below). Phase 3 turned the Node binding into a standalone local npm package **`chelsea-core`** (repo root; async + sync APIs, TypeScript declarations, explicit lifecycle/errors, Linux prebuild convention, pack audit/smoke — not published). No model weights or voice embeddings are bundled — private Fortune (and any Flamingo pack) is never copied or exposed by tests/bindings. No project license has been selected yet — do not publish until the audit below is resolved.

### Building (Linux, verified 2026-12-18)

Local dependencies are expected (gitignored) under `engine/deps/`: `ort132` (ONNX Runtime 1.32), `pocketfft` (header-only), `rnnoise` (prebuilt `.libs/librnnoise.a` on Linux; built from source on Windows). System: `librubberband-dev`, and for the CLI also `libsndfile1-dev` + `libsamplerate0-dev` (absent on the validation machine, so the CLI was configure-checked only and fails at `find_path(SNDFILE_INCLUDE)`).

```sh
export TMPDIR=/tmp/opencode   # disk temp dir; keep build dirs off tmpfs
cmake -S engine -B "$TMPDIR/chelsea-build" -DCMAKE_BUILD_TYPE=Release \
      -DCHELSEA_BUILD_NODE=ON -DCHELSEA_BUILD_JNI=ON -DCHELSEA_BUILD_CLI=OFF
cmake --build "$TMPDIR/chelsea-build" -j2
```

`CHELSEA_BUILD_JNI=ON` builds `libchelsea_jni.so` (needs a JDK); the Python binding is header-free and loads `libchelsea.so` at runtime.

Phase-2 validation (2026-12-18, `-j2`, public `.onnx` symlinks in `$TMPDIR` staging, synthetic embeddings only): `test_registry` PASS (`91200`), `test_istft_synthetic` PASS (~139 dB round-trip, no fixtures needed), `smoke` PASS, `test_audio_dsp` PASS (`16000 34830`), Python parity PASS (`91200`), Node smoke + registry parity PASS (`91200`), JNI host-JVM harness PASS (`91200`). The original `test_encoder`/`test_converter`/`test_decoder`/`test_engine`/`test_istft` still abort on missing `tests/*.bin` fixtures (unresolved, unchanged from phase 1 — not a regression); the five original fixture comparisons remain blocked, only ISTFT coverage was recovered synthetically. Exported symbols: all phase-1 `chelsea_*`/`nr_*` symbols intact plus the new ABI/registry symbols (43 `chelsea_*`/`nr_*` total); no `voracle` symbol remains. `cmake --install` installs `libchelsea.so.2.9.0`, headers under `include/chelsea/`, and ONNX Runtime libs.

## C ABI (v1)

Headers `chelsea.h` (low-level engine) and `chelsea_audio.h` (48 kHz pipeline) are the stable surface; `chelsea_nr.h` (`nr_*`) is unchanged. Key contracts (full text in the headers):

- **Versioning:** `CHELSEA_ABI_VERSION_MAJOR/MINOR/PATCH` (1.0.0) and `chelsea_abi_version()`; breaking changes bump major, additive changes bump minor.
- **Errors:** int-returning calls return `CHELSEA_OK` (0) or `CHELSEA_ERR_*` (negative); `chelsea_last_error()`/`chelsea_audio_error()` give a thread-local message. Wrong dimension, non-finite samples, and invalid arguments are rejected without mutating handle state.
- **Ownership:** create/set-target/register copy embedding data; process/flush outputs are borrowed (valid until the next call on the same handle); destroy is NULL-safe.
- **Thread safety:** one handle per thread at a time; distinct handles may run concurrently (registry locks internally).
- **Embedding dimension:** `chelsea_embedding_dim()` (256 for the current model pack, from the `gtm`/`dit` `{1,256}` inputs) — no longer a hard-coded literal at call sites.
- **Registry:** `register` (copy, `overwrite` flag), `exists`, `count`, `list` (two-call, sorted, newline-separated), `get`, `selected`, `select` (copies into the engine + resets), `remove` (selected entry rejected with `CHELSEA_ERR_INVALID_STATE` until another embedding/direct target is loaded). The direct `chelsea_set_target`/`chelsea_audio_target` APIs are kept and clear the recorded selection.

Minimal C example (`include/chelsea/` installed headers): see `engine/examples/sdk_smoke.c` (create → process 960-sample frames → finish → destroy), plus `engine/tests/test_registry.c` for the full registry lifecycle.

## Bindings

All bindings call the same C ABI; none duplicate inference.

- **Node / `chelsea-core` npm package** (repo root): standalone local package wrapping the same addon. `Chelsea` (async, worker-thread, serialized per handle) and `ChelseaSync` (direct serialized native calls) both expose `process/finish/reset/configure/adaptive/setTarget` plus the full embedding registry (`registerEmbedding/embeddingExists/embeddingCount/embeddingList/getEmbedding/selectedEmbedding/removeEmbedding/selectEmbedding`), with typed `ChelseaError` (`code` = `CHELSEA_ERR_*`) and idempotent `close()`. TypeScript declarations in `index.d.ts`. Legacy `engine/node/` scripts remain runnable via a compat shim. See "Node.js package" below.
- **Python** (`engine/python/chelsea.py`): ctypes, no numpy required. `ChelseaAudio(models, target)` is a context manager with idempotent `close()`; registry methods mirror C. Run `CHELSEA_LIB=<libchelsea.so> python3 engine/tests/test_parity.py <models>`.
- **Kotlin/JNI** (`engine/kotlin/`): `ChelseaAudio` (`AutoCloseable`, explicit `close()`) over a thin JNI bridge (`JNI_ChelseaAudio.cpp` → `libchelsea_jni.so`, `-DCHELSEA_BUILD_JNI=ON`). Phase 3 (2026-12-18): an Android SDK/NDK **does** exist on this host (`/partitions/donnees/sdk/android-sdk`, NDK 27.x, platform android-36 — note the stale `ANDROID_SDK_ROOT=/opt/android-sdk` env var), and the Kotlin source was **compiled and run on the host JVM** (embedded `kotlin-compiler-embeddable` 2.2.10 from the Gradle cache; `javac`/`java` host harness `PASS 91200`). This validates the Kotlin/JNI signatures on desktop JVM only — **it is not an Android build**: configuring with the NDK toolchain fails at `find_library(rubberband)` (no Android Rubber Band build) and the bundled ONNX Runtime is Linux x86_64 only. Android `.so`s and APK/AAB remain unbuilt and untested.

```python
from chelsea import ChelseaAudio, synthetic_embedding
emb = synthetic_embedding()               # test-only, never a real voice
with ChelseaAudio("path/to/models", emb) as eng:
    eng.register_embedding("alt", emb)
    eng.select_embedding("alt")
    out = eng.process([0.0] * 960)        # 960 mono samples @ 48 kHz
    tail = eng.finish()
```

## Node.js package (`chelsea-core`)

Standalone local npm package at the repo root turning the `chelsea_node.node` N-API addon into a usable module. **Not published** — no project license has been selected (see the audit in ROADMAP.md); `package.json` deliberately declares no `license` field. Zero runtime dependencies; no model weights, private embeddings, or unreviewed dependencies are bundled.

```js
const { Chelsea, ChelseaSync, ChelseaError } = require('chelsea-core');

const target = new Float32Array(256); target[0] = 1;   // synthetic test embedding

// Asynchronous (worker thread; calls serialized FIFO per handle):
const v = await Chelsea.create('path/to/models', target);
try {
  const y = await v.process(new Float32Array(960));     // exactly 960 @ 48 kHz
  await v.registerEmbedding('alt', target);
  await v.selectEmbedding('alt');
  const tail = await v.finish();                        // drain; 2nd finish is []
  await v.reset();
} catch (e) {
  if (e instanceof ChelseaError) console.error(e.code, e.message); // CHELSEA_ERR_*
} finally {
  await v.close();                                      // idempotent
}

// Synchronous (direct addon calls; blocks the event loop during inference):
const s = new ChelseaSync('path/to/models', target);
const y2 = s.process(new Float32Array(960));
s.close();                                              // idempotent
```

Errors reject/throw `ChelseaError` with `code` mirroring `CHELSEA_ERR_*` (`-1` invalid argument, `-2` invalid state, `-3` not found, `-4` already exists, `-5` internal) and `errorName` (`'invalid argument'`, …). Calls after `close()` fail with `INVALID_STATE` without touching native state; a rejected call never poisons the async queue. `close()` waits for queued calls to settle before destroying the native handle.

### Binary loading and platform conventions

The addon is located in this order (an explicit override must exist, otherwise resolution fails with a clear error naming the path):

1. `options.addon` argument;
2. `$CHELSEA_ADDON`;
3. `prebuilds/linux-x64-glibc/chelsea_node.node` (Linux + glibc suffix convention);
4. `prebuilds/<platform>-<arch>/chelsea_node.node`;
5. `build/Release/chelsea_node.node` (package-local build-from-source output);
6. `<package>/chelsea_node.node`.

Only Linux x86_64 is prebuilt here. **There are no prebuilt Windows or Android binaries** — Windows/macOS/other-arch users build from source (below), and Android uses the separate Kotlin/JNI binding (not Node). The Linux prebuild (`prebuilds/linux-x64-glibc/`, gitignored, staged locally) contains only reviewed binaries: `chelsea_node.node`, `libchelsea.so.2`, `libonnxruntime.so.1`, `libonnxruntime_providers_shared.so` (the `.node` and libraries reference each other via `$ORIGIN` RUNPATH, so the directory is self-contained apart from system `librubberband`/libc).

### Building the native module from source

Requires the gitignored local dependencies under `engine/deps/` (ONNX Runtime 1.32 `ort132`, `pocketfft`, prebuilt `rnnoise`), system `librubberband-dev`, and Node headers (`node_api.h`, from a local Node install):

```sh
export TMPDIR=/path/to/disk-tmp        # keep build dirs off tmpfs
cmake -S engine -B "$TMPDIR/chelsea-build" -DCMAKE_BUILD_TYPE=Release \
      -DCHELSEA_BUILD_NODE=ON -DCHELSEA_BUILD_JNI=OFF -DCHELSEA_BUILD_CLI=OFF
cmake --build "$TMPDIR/chelsea-build" -j2 --target chelsea_node
# then either point CHELSEA_ADDON at the built chelsea_node.node, or stage
# the prebuild (chelsea_node.node + libchelsea.so.2 + libonnxruntime*.so,
# $ORIGIN-linked) under prebuilds/linux-x64-glibc/ as described above.
```

### Tests and pack audit

```sh
export TMPDIR=/path/to/disk-tmp
CHELSEA_TEST_MODELS=/path/to/models npm test                      # lifecycle/errors/concurrent/parity/loading
node scripts/prepack-audit.cjs                                    # whitelist audit before packing
CHELSEA_TEST_MODELS=/path/to/models node scripts/pack-smoke.cjs   # npm pack → tarball audit → offline install → inference smoke
```

`npm pack` runs the prepack audit first (`scripts/prepack-audit.cjs`): it verifies the `files` whitelist against the actual tree, rejects weights/embeddings/caches/symlinks under packed paths, limits the prebuild to reviewed binaries, and confirms no license is claimed and no runtime dependencies exist. Run Phase-3 validation (2026-12-18): 20/20 Node tests pass (close/error/concurrent/parity/loading); legacy `engine/node/smoke.cjs` + `registry_smoke.cjs` pass via the shim (`91200`); `npm pack` + offline install smoke passes (tarball: 10 files, no weights/private data); `index.d.ts` typechecks strict with a consumer sample.

## Provenance

Recovered directly from the original Voracle-Private engine at commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`, authored by fox3000foxy, before the transition to Beatrice. Third-party dependency and model licensing remains to be audited before public distribution.
