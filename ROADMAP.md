# Roadmap

- [x] Reproduce the upstream engine build and tests with public model fixtures (2026-12-18; build/smoke/DSP/Node/C-SDK pass, `.bin` fixture tests blocked on missing fixtures — see unresolved items).
- [ ] Audit dependencies, licenses, and source provenance; preserve attribution. (Partial: see "Dependency licensing audit" below.)
- [ ] Separate streaming inference, DSP and optional audio effects.
- [ ] Define a versioned Chelsea C ABI with explicit ownership, errors, lifecycle and thread-safety contracts.
- [x] Rename Voracle → Chelsea (project, library, C ABI, headers, CLI, Node module, CMake options, env vars, C++ namespace) with behavior unchanged and exported-symbol comparison (2026-12-18).
- [ ] Provide installable CMake targets and shared libraries for Linux (done, verified), Windows and Android (untested).
- [x] Validate existing Node.js binding against the renamed ABI (smoke PASS, 91200 samples); Python and Kotlin/JNI bindings still TODO.
- [ ] Add binding parity tests, streaming benchmarks and minimal integration examples.
- [ ] Evaluate FreeV and additional inference backends without coupling the public API to MeanVC2.
- [ ] Publish versioned packages after CI and license review.

## Original engine reference

- Source: `fox3000foxy/Voracle-Private`, commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21` (`enable silence suspension and recover quiet backlog`, 2026-12-13).
- Direct parent of the first Beatrice desktop commit `265b0838988333f42e428300b5f07aa437a4f72f`.
- [x] Recover `engine/` directly from this original history, not the VoiceMaude fork.
- [ ] Audit third-party licenses and exclude private models before publication.

## Speaker embeddings

- Offer Flamingo embeddings as an optional distributable pack for all bindings, subject to redistribution rights.
- Expose a common register/load/select/remove API for custom embeddings, with dimension and finite-value validation and explicit ownership semantics.
- Use Fortune embedding only in private local tests; never commit or distribute it. Public CI uses synthetic fixtures; keep real conversion tests separate.

## Initial maintenance pass (2026-12-18)

- Baseline: built the imported engine as-is (`-DVORACLE_BUILD_CLI=OFF -DVORACLE_BUILD_NODE=ON`, `-j2`, build dir under `$TMPDIR`). Local deps reused via gitignored symlinks in `engine/deps/` → `Voracle/voracle-repo/engine/deps/` (`ort132`, `pocketfft`, prebuilt `rnnoise`); nothing copied into the repo and no other repo modified. Public fixture staging (TMPDIR only, symlinks to `.onnx` sessions: `fbank`, `asr`, `gtm`, `dit`, `freev`, `vocos`, `crepe_tiny`) — the sibling `target.npy` was **not** used: it is byte-identical to the private `fortune_v20.npy`, so tests/Node used synthetic targets only.
- Baseline results: `smoke` PASS, `test_audio_dsp` PASS (`16000 34830`), Node smoke PASS (`91200` samples); `test_encoder`/`test_converter`/`test_decoder`/`test_engine`/`test_istft` abort (missing `tests/*.bin` fixtures, absent everywhere locally). CLI configure fails on this machine: `libsndfile1-dev` not installed (`sndfile.h` missing); `librubberband-dev`/`libsamplerate0-dev` present.
- Rename: `project(Chelsea)`, `libchelsea` (+`chelsea_dsp`), `chelsea_*`/`chelsea_audio_*` C ABI, `chelsea.h`/`chelsea_audio.h`/`chelsea_nr.h` (installed to `include/chelsea/`), `chelsea-cli`, `chelsea_node.node`, Node class `Chelsea`, `CHELSEA_BUILD_*` options, `CHELSEA_START_BLOCK`/`CHELSEA_CROSSFADE_MS`, `chelsea::` namespace, ORT env name `Chelsea`. The optional server's hardcoded private default embedding was replaced with a generic `target` default. `nr_*`/`rnnoise_*` symbols intentionally unchanged. No DSP/inference code changed.
- After rename: clean rebuild with `-DCHELSEA_BUILD_CLI=OFF -DCHELSEA_BUILD_NODE=ON`, `-j2`. Same passes (`smoke`, `test_audio_dsp`, Node smoke `91200`, C SDK example `91200 samples` via installed headers), same fixture-missing aborts, CLI configure fails identically on missing `sndfile.h`. Exported C symbols (35) match the baseline exactly under `voracle_*`→`chelsea_*`; zero `voracle` symbols remain in `libchelsea.so`. `cmake --install` verified (`libchelsea.so.2.9.0`, `include/chelsea/*`, ORT libs).
- Not done (by design): no new features/bindings/model downloads, no project license chosen, no commit/push/publish.

## Dependency licensing audit (partial, 2026-12-18)

| Dependency | License evidence | Status |
| --- | --- | --- |
| ONNX Runtime 1.32 (`ort132`) | MIT (`onnxruntime_c_api.h` header notice) | OK to redistribute subject to project license decision |
| pocketfft (`pocketfft_hdronly.h`, commit `4d865cba…`) | BSD-style terms in file header (Max-Planck-Society et al.) | Confirm exact clause set before publishing |
| RNNoise (`rnnoise`) | BSD 3-clause (`COPYING`, Xiph/Jean-Marc Valin et al.) | OK; retain notices |
| Rubber Band (`librubberband`, system) | GPL — **unresolved**: must confirm exception/compatible use before distributing `libchelsea` linked with it | BLOCKER for release |
| libsndfile / libsamplerate (system, CLI only) | LGPL/BSD respectively — **unresolved**: confirm dev-package versions and redistribution terms | CLI only; confirm before release |
| MeanVC2 / Vocos / FreeV / CREPE model weights (`.onnx`, not bundled) | **Unresolved**: upstream weight licenses and training-data rights not audited; FreeV is used by the decoder despite being listed as a future target | BLOCKER for bundling weights |
| `audio_coefficients.hpp` (resample FIR / SOS tables) | **Unresolved**: generation script/provenance not in repo | Document or regenerate before release |

## Unresolved items

- Missing test fixtures: `tests/*.bin` (`encoder_input`, `target`, `converter_*`, `decoder_reference`, `real_/imag_/reference_*`) exist nowhere locally — the five fixture tests cannot pass yet; regenerate with synthetic/public data or locate them in private history (do not commit private embeddings).
- `libsndfile1-dev` absent → `chelsea-cli` not built/validated on this machine.
- Windows/Android builds untested; `rnnoise` on Windows is built from source in CMake (untested here).
- Server (`CHELSEA_BUILD_SERVER`, OFF) references external Boost.Beast/JSON headers and studio assets not in this repo — untested, likely stale.
- Project license undecided; Rubber Band GPL linkage and model-weight rights must be resolved before any publication.
