# Chelsea Core

A modular voice conversion runtime intended to make real-time voice conversion easier to integrate into other applications.

Chelsea Core originates from the legacy MeanVC2-based engine previously used by [Voracle](https://github.com/fox3000foxy/Voracle).

**Chelsea Core is not the engine currently used by Voracle.** Voracle now uses Beatrice v2.

The goal is to provide a reusable streaming inference and audio processing library, with a stable C API, language bindings and interchangeable model backends and vocoders. MeanVC2 and Vocos are the initial architecture; FreeV and other backends are future integration targets, not verified features of this import.

## Status

Early development. The engine has been renamed Voracle → Chelsea (project, `libchelsea`, C ABI `chelsea_*`/`chelsea_audio_*`, headers `chelsea.h`/`chelsea_audio.h`/`chelsea_nr.h`, `chelsea-cli`, `chelsea_node.node`, Node `Chelsea` class, CMake options `CHELSEA_BUILD_*`, env vars `CHELSEA_START_BLOCK`/`CHELSEA_CROSSFADE_MS`, C++ namespace `chelsea::`); inference/DSP behavior is unchanged (see validation below). No model weights or voice embeddings are bundled. No project license has been selected yet — do not publish until the audit below is resolved.

### Building (Linux, verified 2026-12-18)

Local dependencies are expected (gitignored) under `engine/deps/`: `ort132` (ONNX Runtime 1.32), `pocketfft` (header-only), `rnnoise` (prebuilt `.libs/librnnoise.a` on Linux; built from source on Windows). System: `librubberband-dev`, and for the CLI also `libsndfile1-dev` + `libsamplerate0-dev` (absent on the validation machine, so the CLI was configure-checked only and fails at `find_path(SNDFILE_INCLUDE)`).

```sh
export TMPDIR=/tmp/opencode   # disk temp dir; keep build dirs off tmpfs
cmake -S engine -B "$TMPDIR/chelsea-build" -DCMAKE_BUILD_TYPE=Release \
      -DCHELSEA_BUILD_NODE=ON -DCHELSEA_BUILD_CLI=OFF
cmake --build "$TMPDIR/chelsea-build" -j2
```

Tests assume a `../models` directory relative to the working directory and `tests/*.bin` fixtures relative to `engine/`; run them from a staging dir that symlinks the public `.onnx` sessions (never private embeddings). Results (identical before/after rename): `smoke` PASS (all six sessions load), `test_audio_dsp` PASS (`16000 34830`), Node smoke PASS (`91200` samples), C SDK example PASS; `test_encoder`/`test_converter`/`test_decoder`/`test_engine`/`test_istft` abort on missing `tests/*.bin` fixtures (none exist locally — unresolved, not a rename regression). Exported symbols match exactly under the `voracle_*`→`chelsea_*` mapping (35 C symbols incl. unchanged `nr_*`/`rnnoise_*`); no `voracle` symbol remains. `cmake --install` installs `libchelsea.so.2.9.0`, headers under `include/chelsea/`, and ONNX Runtime libs.

## Provenance

Recovered directly from the original Voracle-Private engine at commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`, authored by fox3000foxy, before the transition to Beatrice. Third-party dependency and model licensing remains to be audited before public distribution.
