# Chelsea Core

A modular voice conversion runtime intended to make real-time voice conversion easier to integrate into other applications.

Chelsea Core originates from the legacy MeanVC2-based engine previously used by [Voracle](https://github.com/fox3000foxy/Voracle).

**Chelsea Core is not the engine currently used by Voracle.** Voracle now uses Beatrice v2.

The goal is to provide a reusable streaming inference and audio processing library, with a stable C API, language bindings and interchangeable model backends and vocoders. MeanVC2 and Vocos are the initial architecture; FreeV and other backends are future integration targets, not verified features of this import.

## Status

Early development. The engine has been renamed Voracle → Chelsea (project, `libchelsea`, C ABI `chelsea_*`/`chelsea_audio_*`, headers `chelsea.h`/`chelsea_audio.h`/`chelsea_nr.h`, `chelsea-cli`, `chelsea_node.node`, Node `Chelsea` class, CMake options `CHELSEA_BUILD_*`, env vars `CHELSEA_START_BLOCK`/`CHELSEA_CROSSFADE_MS`, C++ namespace `chelsea::`); inference/DSP behavior is unchanged (see validation below). Phase 2 stabilized the C ABI as **versioned ABI v1** (`CHELSEA_ABI_VERSION_*` / `chelsea_abi_version()`), documented ownership/error/lifecycle/thread-safety contracts in the headers, and added a per-handle **embedding registry** (`register/exists/count/list/get/selected/select/remove`) with dimension + finite-value validation, plus Python (ctypes) and Kotlin/JNI bindings with the same semantics (see "C ABI" and "Bindings" below). No model weights or voice embeddings are bundled — private Fortune (and any Flamingo pack) is never copied or exposed by tests/bindings. No project license has been selected yet — do not publish until the audit below is resolved.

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

- **Node** (`engine/node/`): worker-thread wrapper `Chelsea` with `process/finish/reset/target/configure/adaptive` and `registerEmbedding/embeddingExists/embeddingCount/embeddingList/getEmbedding/selectedEmbedding/removeEmbedding/selectEmbedding`; addons expose the same ops. Run `node engine/node/registry_smoke.cjs <addon.node> <models>`.
- **Python** (`engine/python/chelsea.py`): ctypes, no numpy required. `ChelseaAudio(models, target)` is a context manager with idempotent `close()`; registry methods mirror C. Run `CHELSEA_LIB=<libchelsea.so> python3 engine/tests/test_parity.py <models>`.
- **Kotlin/JNI** (`engine/kotlin/`): `ChelseaAudio` (`AutoCloseable`, explicit `close()`) over a thin JNI bridge (`JNI_ChelseaAudio.cpp` → `libchelsea_jni.so`, `-DCHELSEA_BUILD_JNI=ON`). **No Android NDK exists on the validation host, so JNI was validated on the desktop JVM only** via the `engine/kotlin/host/` Java harness (identical JNI signatures); the Kotlin file itself was not compiled (no `kotlinc` on this machine). Android builds remain untested.

```python
from chelsea import ChelseaAudio, synthetic_embedding
emb = synthetic_embedding()               # test-only, never a real voice
with ChelseaAudio("path/to/models", emb) as eng:
    eng.register_embedding("alt", emb)
    eng.select_embedding("alt")
    out = eng.process([0.0] * 960)        # 960 mono samples @ 48 kHz
    tail = eng.finish()
```

## Provenance

Recovered directly from the original Voracle-Private engine at commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`, authored by fox3000foxy, before the transition to Beatrice. Third-party dependency and model licensing remains to be audited before public distribution.
