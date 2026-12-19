# Chelsea Core

A modular voice conversion runtime intended to make real-time voice conversion easier to integrate into other applications.

Chelsea Core originates from the legacy MeanVC2-based engine previously used by [Voracle](https://github.com/fox3000foxy/Voracle).

**Chelsea Core is not the engine currently used by Voracle.** Voracle now uses Beatrice v2.

The goal is to provide a reusable streaming inference and audio processing library, with a stable C API, language bindings and interchangeable model backends and vocoders. MeanVC2 and Vocos are the initial architecture; FreeV and other backends are future integration targets, not verified features of this import.

## Quickstart (Node.js, first-use model download)

Requires Node >= 18 on Linux x64 (glibc) for the 0.1.0 prebuild. The
npm tarball carries **no ONNX weights** (only `models/catalog.json`
pins and license texts — the bundled 220 MB tarball exceeded npm's
publish limit). On first use without an explicit models override, the
five pinned models (`fbank`, `asr`, `gtm`, `dit`, `freev`, own licenses
— see `models/LICENSES.md`) download from the GitHub release
`models-v1`, are SHA-256-verified, and cache under
`~/.cache/chelsea-core/models-v1/` (respecting `$XDG_CACHE_HOME`);
later runs reuse the cache offline. The seven built-in voice
embeddings ship in the tarball:

```sh
npm install chelsea-core   # once published; for local prep use the packed tarball
```

```js
const fs = require("node:fs/promises");
const { Chelsea, convertWav, loadBuiltinEmbedding } = require("chelsea-core");

// Cached/downloaded models by default; actual Skye built-in embedding:
const v = await Chelsea.create(loadBuiltinEmbedding("skye").values);
try {
  const y = await v.process(new Float32Array(960)); // 960 mono samples @ 48 kHz
  const { wav, stats } = await convertWav(v, await fs.readFile("in.wav"));
  await fs.writeFile("out-skye.wav", wav);
  console.log(`converted: ${stats.outputSeconds.toFixed(2)} s out, RTF ${stats.rtf.toFixed(3)}`);
} finally {
  await v.close(); // idempotent
}
```

Bring your own models instead (explicit override — the directory must
exist and contain the same five files): `Chelsea.create("/path/to/models", target)`,
`Chelsea.create(target, { models: "/path/to/models" })`, or the
`CHELSEA_MODELS` environment variable. Explicit overrides are used
exactly as given (never downloaded or hash-checked). Without any
override, resolution prefers a staged development `models/` tree (when
present at pinned sizes), then the verified cache, downloading on
first use (async in-process for `Chelsea.create`; bounded child
process for `ChelseaSync`). Relevant options/env:
`{ cacheDir, modelBaseUrl, downloadModels: false, silent: true,
onProgress }` / `$CHELSEA_CACHE_DIR`, `$CHELSEA_MODELS_BASE_URL`,
`$CHELSEA_DOWNLOAD_MODELS=0`, `$CHELSEA_MODELS_SILENT=1`. Terminal
progress is a tqdm-like bar on stderr (TTY only; silent/non-TTY runs
stay quiet). Platform support: the Linux x86_64 glibc prebuild is
verified locally (npm metadata is restricted to it for 0.1.0); other
platforms load their own staged prebuild when present and otherwise
build from source (see "Binary loading and platform conventions" and
`docs/distribution.md`). Only use voices/embeddings you have the rights
to use, with the speaker's consent. Supervisor publishing steps:
`docs/release-models.md`.

## Status

Early development. The engine has been renamed Voracle → Chelsea (project, `libchelsea`, C ABI `chelsea_*`/`chelsea_audio_*`, headers `chelsea.h`/`chelsea_audio.h`/`chelsea_nr.h`, `chelsea-cli`, `chelsea_node.node`, Node `Chelsea` class, CMake options `CHELSEA_BUILD_*`, env vars `CHELSEA_START_BLOCK`/`CHELSEA_CROSSFADE_MS`, C++ namespace `chelsea::`); inference/DSP behavior is unchanged (see validation below). Phase 2 stabilized the C ABI as **versioned ABI v1** (`CHELSEA_ABI_VERSION_*` / `chelsea_abi_version()`), documented ownership/error/lifecycle/thread-safety contracts in the headers, and added a per-handle **embedding registry** (`register/exists/count/list/get/selected/select/remove`) with dimension + finite-value validation, plus Python (ctypes) and Kotlin/JNI bindings with the same semantics (see "C ABI" and "Bindings" below). Phase 3 turned the Node binding into a standalone local npm package **`chelsea-core`** (repo root; async + sync APIs, TypeScript declarations, explicit lifecycle/errors, Linux prebuild convention, pack audit/smoke — not published). Phase 5 (2026-12-19) added Node Web Streams adapters and offline WAV conversion on top of the async handle (see "Web Streams adapters" and "Offline WAV conversion" below), plus an offline benchmark script and a runnable conversion example; verification at that point remained synthetic-embedding only (see ROADMAP "Phase 5 pass"). Phase 6 (2026-12-19) added the Python equivalents — a `chelsea_core` package with synchronous iterable streaming, an asyncio adapter, and offline WAV conversion over the same ctypes/C ABI (see "Python package" below and ROADMAP "Phase 6 pass"). Phase 7 (2026-12-19) located the legitimate local MeanVC2 Skye embedding (public Voracle v1.0.1 APK extraction, hash-pinned in the public catalogs — see docs/embeddings.md "Provenance") and added a shared optional embedding catalog/loader for C++/Node/Python/Kotlin (ABI 1.1); the fixture was used for local inference/listening checks only at that time (its redistribution licence was then unreviewed — see docs/embeddings.md). No model weights are bundled, and private Fortune (and any Beatrice/Flamingo pack) is never copied or exposed by tests/bindings. No project license has been selected yet — do not publish until the audit below is resolved. Phase 8 (2026-12-19) adds reproducible pinned native builds and multiplatform packaging (CMake platform selection, `scripts/fetch-deps.sh`/`stage-prebuild.sh`/`audit-artifacts.cjs`, a CI artifact matrix, platform-aware Node/Python loaders, an Android/JNI packaging skeleton): Linux x86_64 is verified locally against both the legacy and the pinned-upstream dependency sets; other platforms are CI-only or blocked on an upstream ONNX Runtime asset — see [`docs/distribution.md`](docs/distribution.md) for the authoritative matrix. Phase 9 (2026-12-19) ships the seven allowlisted public-catalog MeanVC2 embeddings (skye, sebastien, axel, harper, quinn, justus, solara) as **built-ins** — embedded in `libchelsea` (C ABI 1.2) and shipped as data files in the Node/Python packages, with list/load/register accessors in every SDK and the packaging audits allowlisting exactly those seven `.f32` files (SHA-256 verified); the project owner explicitly confirmed redistribution permission for them (no license name is asserted — see `docs/embeddings.md` "Built-in catalog"). Custom catalogs are unchanged; Fortune and Beatrice/Flamingo assets remain excluded. Phase 10 (2026-12-19) adopts **Signalsmith Stretch** (MIT, pinned headers) as the only/default pitch backend — the project owner judged it better than Rubber Band on Record17 Skye +7 comparisons (approval scope and limits in [`docs/distribution.md`](docs/distribution.md) "Pitch backend") — with the low-latency 1024/256 preset, an exact-count `flush()` tail drain in `finish()`, and the measured post-RNNoise strength policy (on by default). Rubber Band is no longer a dependency anywhere. Zero-pitch output is bit-identical to before except a documented +480-sample flush tail (standard streaming total 91200 → 91680); shifted output changes by design (new backend + policy). The legacy-vs-from-source RNNoise weights difference is unchanged and documented as unresolved in `docs/distribution.md`.

### Building (Linux, verified 2026-12-18)

Local dependencies are expected (gitignored) under `engine/deps/`: `ort132` (ONNX Runtime 1.32), `pocketfft` (header-only), `rnnoise` (prebuilt `.libs/librnnoise.a` on Linux; built from source on Windows), `signalsmith-stretch` + `signalsmith-linear` (pinned MIT headers, fetched by `scripts/fetch-deps.sh`). No system pitch-shifter package is needed. For the CLI also `libsndfile1-dev` + `libsamplerate0-dev` (absent on the validation machine, so the CLI was configure-checked only and fails at `find_path(SNDFILE_INCLUDE)`).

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

- **Versioning:** `CHELSEA_ABI_VERSION_MAJOR/MINOR/PATCH` (1.2.0) and `chelsea_abi_version()`; breaking changes bump major, additive changes bump minor.
- **Errors:** int-returning calls return `CHELSEA_OK` (0) or `CHELSEA_ERR_*` (negative); `chelsea_last_error()`/`chelsea_audio_error()` give a thread-local message. Wrong dimension, non-finite samples, and invalid arguments are rejected without mutating handle state.
- **Ownership:** create/set-target/register copy embedding data; process/flush outputs are borrowed (valid until the next call on the same handle); destroy is NULL-safe.
- **Thread safety:** one handle per thread at a time; distinct handles may run concurrently (registry locks internally).
- **Embedding dimension:** `chelsea_embedding_dim()` (256 for the current model pack, from the `gtm`/`dit` `{1,256}` inputs) — no longer a hard-coded literal at call sites.
- **Registry:** `register` (copy, `overwrite` flag), `exists`, `count`, `list` (two-call, sorted, newline-separated), `get`, `selected`, `select` (copies into the engine + resets), `remove` (selected entry rejected with `CHELSEA_ERR_INVALID_STATE` until another embedding/direct target is loaded). The direct `chelsea_set_target`/`chelsea_audio_target` APIs are kept and clear the recorded selection. Phase 7 (ABI 1.1, additive) adds optional **embedding files**: `chelsea_embedding_load_file` / `chelsea_embedding_inspect_file` (handle-independent; `.f32` raw f32le or restricted `.npy`, 1 MiB cap, exact dim + finite + optional SHA-256 pin) and `chelsea_embedding_register_file` / `chelsea_audio_embedding_register_file`. Phase 9 (ABI 1.2, additive) adds the **built-in catalog**: `chelsea_builtin_embedding_count/id/info/load` plus `chelsea_embedding_register_builtin` / `chelsea_audio_embedding_register_builtin` for the seven allowlisted embeddings — see "Embedding catalogs and built-ins" below and `docs/embeddings.md`.

Minimal C example (`include/chelsea/` installed headers): see `engine/examples/sdk_smoke.c` (create → process 960-sample frames → finish → destroy), plus `engine/tests/test_registry.c` for the full registry lifecycle.

## Bindings

All bindings call the same C ABI; none duplicate inference.

- **Node / `chelsea-core` npm package** (repo root): standalone local package wrapping the same addon. `Chelsea` (async, worker-thread, serialized per handle) and `ChelseaSync` (direct serialized native calls) both expose `process/finish/reset/configure/adaptive/setTarget` plus the full embedding registry (`registerEmbedding/embeddingExists/embeddingCount/embeddingList/getEmbedding/selectedEmbedding/removeEmbedding/selectEmbedding`), with typed `ChelseaError` (`code` = `CHELSEA_ERR_*`) and idempotent `close()`. Phase 5 adds Web Streams adapters (`createChelseaTransformStream`, `createChelseaPcmTransformStream`) and offline WAV conversion (`convertWav`/`decodeWav`/`encodeWav`) over the async handle. TypeScript declarations in `index.d.ts`. Legacy `engine/node/` scripts remain runnable via a compat shim. See "Node.js package" below.
- **Python** (`python/chelsea_core/`, phase 6): ctypes, stdlib-only (no numpy). `ChelseaAudio(models, target)` is a context manager with idempotent `close()`; registry methods mirror C. Phase 6 adds equivalent streaming (`stream_samples`/`stream_pcm` + `FrameProcessor`/`PcmFrameProcessor`), an asyncio adapter (`AsyncChelseaHandle`, `astream_samples`/`astream_pcm`), and offline WAV (`convert_wav`/`decode_wav`/`encode_wav`, `convert_wav_async`) — see "Python package" below. The historical `engine/python/chelsea.py` remains as a re-export shim, so `CHELSEA_LIB=<libchelsea.so> python3 engine/tests/test_parity.py <models>` still passes (`PASS 91680` since phase 10).
- **Kotlin/JNI** (`engine/kotlin/`): `ChelseaAudio` (`AutoCloseable`, explicit `close()`) over a thin JNI bridge (`JNI_ChelseaAudio.cpp` → `libchelsea_jni.so`, `-DCHELSEA_BUILD_JNI=ON`). Phase 3 (2026-12-18): an Android SDK/NDK **does** exist on this host (`/partitions/donnees/sdk/android-sdk`, NDK 27.x, platform android-36 — note the stale `ANDROID_SDK_ROOT=/opt/android-sdk` env var), and the Kotlin source was **compiled and run on the host JVM** (embedded `kotlin-compiler-embeddable` 2.2.10 from the Gradle cache; `javac`/`java` host harness `PASS 91200`). This validates the Kotlin/JNI signatures on desktop JVM only — **it is not an Android build**: since phase 10 the NDK toolchain configures and compiles (Signalsmith headers are arch-independent), but linking needs an Android ONNX Runtime build (the bundled one is Linux x86_64 only). Android `.so`s and APK/AAB remain unbuilt and untested.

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

Standalone npm package at the repo root turning the `chelsea_node.node` N-API addon into a usable module. **0.1.0 prepared for direct npm publish (not yet published — supervisor step, see `docs/release-models.md`)**: Chelsea code is MIT, Copyright (c) 2026 fox3000foxy (`LICENSE`, owner-confirmed); template-derived files keep their separate MIT notice (`LICENSE-MIT`). Zero runtime dependencies. The five verified redistributable models are GitHub release `models-v1` assets (no `.onnx` in the tarball after the 220 MB / HTTP 413 failure): first use downloads them into the verified per-user cache (explicit override via argument/`options.models`/`$CHELSEA_MODELS` unchanged; catalog + license texts ship in npm — see Quickstart, `models/LICENSES.md`, `docs/model-audit.md`); the seven owner-confirmed built-in embeddings ship as data + embedded copy (see "Embedding catalogs and built-ins" below). No private assets are bundled.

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

### Web Streams adapters (phase 5)

Two `TransformStream` factories sit on an async `Chelsea` handle (full contract in the `lib/stream.cjs` module docstring):

- `createChelseaTransformStream(handle, options)` — `Float32Array` chunks in, `Float32Array` chunks out (mono 48 kHz). Input chunks may be any size; samples are reassembled into 960-sample frames and processed in order. A chunk's `transform()` promise resolves only after its frames are processed and enqueued, giving backpressure once the readable side's queue (16 chunks) fills — consumers must read concurrently with writing (`pipeTo`/`pipeThrough`/`for await` alongside writes).
- `createChelseaPcmTransformStream(handle, options)` — the same pipeline over an explicit byte format: little-endian float32, mono, 48 kHz (`f32le`) in and out. Byte chunks may split samples; partial samples are carried across chunks. Encoding is bit-exact, including `-0`.

Options: `finalFramePolicy` — end-of-stream handling of a partial (<960-sample) frame (for the PCM adapter, first of a trailing 1–3-byte partial sample): `"pad"` (default, zero-pad and process), `"truncate"` (drop), or `"error"` (error the stream). `allowFinishTail` (default `true`) — at flush, call `finish()` and enqueue its drain tail; `false` skips it and loses roughly the last second of lookahead audio. `onFrame(frame)` — optional hook awaited immediately before each frame is handed to the engine (the frame is a view valid only during the call). Output length is engine-native (lookahead + drain tail), **not** equal to input length. Cancelling the readable side stops the pipeline without closing the handle (`reset()` before reuse); engine errors — including closing the handle mid-stream — error the stream with the same `ChelseaError`. Streams are single-use.

### Offline WAV conversion (phase 5)

`convertWav(handle, bytes, options)` converts a complete WAV file offline on an async handle — decode → frame pipeline → encode, with no real-time pacing. `bytes` is a `Buffer`/`Uint8Array` (e.g. from `node:fs/promises.readFile`); the file read itself is outside the API. `decodeWav`/`encodeWav` are also exported directly. The full supported-format contract is in the `lib/wav.cjs` module docstring; in short:

- **Input:** integer PCM 8/16/24/32-bit and IEEE float 32/64-bit, optionally WAVE_FORMAT_EXTENSIBLE wrapping them; 1 channel (used as-is) or 2 channels (averaged to mono); any rate 8000…192000 Hz (48000 passes through, others are resampled to 48000 by a documented linear interpolator — prefer a high-quality source resampler for production). Everything else rejects with `ChelseaError` `INVALID_ARGUMENT` naming the supported set.
- **Output:** canonical 48 kHz mono WAV, `"pcm16"` (default, clamped) or `"float32"` (raw IEEE samples, no clamping, bit-exact — including `-0`).
- **Length policy:** input is grouped into 960-sample frames, a final partial frame zero-padded; output is the concatenated engine output plus the `finish()` tail, so its length is not the input length. `dropFinishTail: true` skips `finish()` (shorter, truncated ending).
- **Timings/RTF:** `timings` reports wall-clock `ioMs` (byte materialization only), `decodeMs`, `initMs` (option validation + `reset()`), `convertMs` (frame loop), `encodeMs`, and `totalMs`. `stats.rtf` is `convertMs` divided by output duration; RTF < 1 means faster than real time. It is a local measurement only and makes no comparison or promise relative to any other engine. `convertWav` resets the handle first and leaves it in the finished state.
- **Batching:** `pipelineDepth` (1…64, default 16) is the number of `process()` calls issued ahead. Per-handle FIFO serialization means depth cannot change semantics or results (verified identical outputs at depths 1/16/64); locally it gave no reliable throughput gain over strict sequential awaiting, so `1` reproduces sequential semantics exactly.

```js
const fs = require('node:fs/promises');
const { Chelsea, convertWav, syntheticEmbedding } = require('chelsea-core');

const v = await Chelsea.create('path/to/models', syntheticEmbedding()); // test-only embedding
try {
  const { wav, timings, stats } = await convertWav(v, await fs.readFile('in.wav'));
  await fs.writeFile('out.wav', wav);
  console.log(`RTF ${stats.rtf.toFixed(3)} (convert ${(timings.convertMs / 1000).toFixed(2)} s)`);
} finally {
  await v.close();
}
```

### Python package (phase 6)

Standalone Python package at `python/` (`chelsea_core`, version 0.1.0 mirroring the npm package; zero runtime dependencies, requires Python >= 3.10; **not published** — `pyproject.toml` deliberately declares no license, see the packaging investigation in `python/README.md`). It is the Python equivalent of the phase-5 Node adapters, over the same ctypes/C ABI with no duplicated inference (`_core.py` is the canonical binding; `engine/python/chelsea.py` re-exports it for legacy in-repo imports):

```python
from array import array
from chelsea_core import ChelseaAudio, convert_wav, stream_samples, synthetic_embedding

with ChelseaAudio("path/to/models", synthetic_embedding()) as eng:  # test-only embedding
    # Synchronous iterable streaming (pull-based; arbitrary chunk sizes):
    for out in stream_samples(eng, chunks):       # array('f') chunks out
        sink.write(out.tobytes())
    # (stream_pcm(eng, byte_chunks) is the f32le bytes-in/bytes-out form;
    #  FrameProcessor/PcmFrameProcessor expose push/flush/cancel directly.)
    result = convert_wav(eng, wav_bytes)          # resets first; leaves handle finished
    print(result.stats.rtf, result.timings.convert_ms)
```

- **Streaming:** `stream_samples`/`FrameProcessor` (float samples, any chunk sizes reassembled into 960-sample frames) and `stream_pcm`/`PcmFrameProcessor` (explicit `f32le` mono 48 kHz bytes both ways; partial samples carried across chunks; encoding bit-exact including `-0.0`). Pull-based generators advance the input only on demand, and processor memory is bounded by construction (< 960 carried samples, < 4 carried bytes, one frame at a time) regardless of stream length. `final_frame_policy` (`"pad"` default/`"truncate"`/`"error"`), `allow_finish_tail`, and the `on_frame` hook mirror the Node options. Cancelling (processor `cancel()`, generator `close()`) stops the pipeline without closing/resetting the handle; processors do not reset at construction.
- **Asyncio adapter:** `AsyncChelseaHandle` wraps a sync handle with serialized `asyncio.to_thread` calls (per-handle FIFO lock; idempotent `close()` that drains in-flight work and rejects queued calls with `INVALID_STATE`); `AsyncFrameProcessor`/`AsyncPcmFrameProcessor`, `astream_samples`/`astream_pcm`, and `convert_wav_async` mirror the Node contracts, including cancellation dropping in-flight output. Duck-typed sync or async handles are accepted structurally, as in Node.
- **Offline WAV:** `convert_wav`/`decode_wav`/`encode_wav` implement the identical supported-format contract as `lib/wav.cjs` (PCM 8/16/24/32 + float 32/64, optional extensible, mono/stereo-averaged, 8000…192000 Hz linear-resampled to 48 kHz; `pcm16` default with JavaScript `Math.round` semantics for byte parity, raw `float32` bit-exact), the same zero-padded final frame + `finish()`-tail length policy (`drop_finish_tail` to skip), `reset()`-first/finished-after lifecycle, and snake_case `timings`/`stats` dataclasses with the same boundaries (`stats.rtf` = convert time / output duration, local measurement only). `pipeline_depth` (1…64) is validated for parity; in Python it has no effect because the C ABI serializes one handle at a time (results identical at every depth, verified).
- **Exact parity (verified):** streaming, PCM streaming, `convert_wav`, and the async paths all produce bit-identical output to driving the direct 960-sample frame API on the same audio (including `-0.0` positions), checked with bounded first-mismatch diagnostics. Legacy `engine/tests/test_parity.py` still passes via the shim (`PASS 91680` since phase 10).
- **Examples/benchmark/tests:** `python/examples/convert_wav.py` (user-supplied `--embedding`, loud synthetic fallback), `python/examples/stream_demo.py` (runs model-free on a fake handle), `python/scripts/benchmark_offline.py`, and stdlib-`unittest` suites in `python/tests/` (see below). Measured 2026-12-19 on this host (2 s synthetic noise, public-model staging, synthetic embedding; medians of 3 across three runs, host-load variance is large): `convert_wav` depth-1 wall RTF 0.58–0.88 across runs (convert-only `stats.rtf` 0.53–0.84; outputs identical at depths 1/16), direct frame API RTF 0.65–0.96 and `stream_samples` 0.73–0.92 (both vs input seconds), peak RSS ~318–330 MiB (`ru_maxrss`). Local measurements only.
- **Packaging (investigated locally, nothing published):** `python/pyproject.toml` (setuptools, no license field, no dependencies) builds offline with the system Python (`/usr/bin/python3 -m pip wheel --no-build-isolation`): `chelsea_core-0.1.0-py3-none-any.whl` (~33 KiB, only the five package modules) plus an sdist carrying tests/examples/scripts; installing the wheel to a `--target` dir and importing/converting from there was verified. The default venv `python3` on this host has no pip/setuptools, so build isolation (which would need network) is a documented blocker for that interpreter — see `python/README.md`.

```sh
PYTHONPATH=python python3 -m unittest discover -s python/tests -v          # model-free; native tests skip
CHELSEA_TEST_MODELS=/path/to/models PYTHONPATH=python timeout 300 python3 -m unittest discover -s python/tests -v
CHELSEA_TEST_MODELS=/path/to/models python3 python/scripts/benchmark_offline.py --seconds 2
python3 python/examples/stream_demo.py   # fake-handle demo, no models/library needed
```

### Embedding catalogs and built-ins (phases 7 + 9)

**Built-ins (phase 9).** Seven allowlisted MeanVC2 embeddings ship
with Chelsea Core — skye, sebastien, axel, harper, quinn, justus,
solara (the voices pinned by the original public Voracle catalog,
each 1024 bytes / 256 finite floats, SHA-256 verified; canonical
files in `embeddings/builtins/`, also embedded in `libchelsea` and
shipped in the Node/Python packages). The project owner explicitly
confirmed redistribution permission for them; no license name is
asserted — see [`docs/embeddings.md`](docs/embeddings.md)
"Built-in catalog" for provenance and accessors in every SDK
(C ABI 1.2 `chelsea_builtin_embedding_*` /
`registerBuiltinEmbedding` / `register_builtin_embedding` /
`registerBuiltinEmbedding`, plus `listBuiltinEmbeddings()` /
`load_builtin_embedding()` / `BUILTIN_EMBEDDINGS`). Packaging
audits allowlist exactly these seven `.f32` files and no model
weights.

**Custom catalogs (phase 7, unchanged).** Applications may also
register user-supplied 256-float MeanVC2 embeddings from files
through one shared format and validation rule set (exact
dimension, finite values, 1 MiB cap, optional SHA-256 pin,
`engine: "meanvc2"` entries only — Beatrice/Flamingo weights are a
different embedding space and are rejected). The full spec, JSON
manifest schema, per-language APIs (C ABI 1.1, Node
`registerEmbeddingFile` + `loadEmbeddingCatalog`, Python
`register_embedding_file` + `load_embedding_catalog`, Kotlin
`registerEmbeddingFile` + `EmbeddingCatalog.kt`),
provenance/rights audit, and the local Skye verification are in
[`docs/embeddings.md`](docs/embeddings.md). In short: catalogs are
JSON manifests referencing your own `.f32`/`.npy` files; everything
is validated before anything is registered; custom-catalog tests
use generated synthetic fixtures, and private embeddings (e.g.
Fortune) must never be committed or passed off as fixtures.

### Benchmark and example

```sh
CHELSEA_TEST_MODELS=/path/to/models node scripts/benchmark-offline.cjs --seconds 10   # or --wav FILE
node examples/convert-wav-to-skye.cjs --models DIR --input in.wav --out out.wav [--builtin skye | --embedding skye.npy]
```

`scripts/benchmark-offline.cjs` times `convertWav` (depths 1 and 16), the sequential async frame API, and the sync frame API separately from init and IO (medians of 3), checks output parity across paths, and reports RTF per its documented definitions. Measured 2026-12-19 on this host (2 s synthetic noise, public-model staging, synthetic embedding): `convertWav` depth 1 RTF 0.538, depth 16 RTF 0.564 (outputs identical to depth 1), async sequential frames RTF 0.949 and sync frames 0.795 (both vs input seconds); async-sequential vs sync frame overhead 19.4%. These are local measurements only.

`examples/convert-wav-to-skye.cjs` converts a WAV (e.g. a properly licensed public-corpus sample such as LibriSpeech, CC BY 4.0) to a target voice: `--models` plus either `--builtin <id>` (one of the seven phase-9 built-ins), `--embedding` (a `.npy` float32 `(256,)` file or raw f32le of exactly 256 values that you are authorized to use), or neither (deterministic **synthetic test embedding**, labelled loudly). A private/unreviewed Flamingo pack must never be passed off here. Phase 9 verified `--builtin` conversions for all seven built-ins on a 2 s synthetic tone/noise input (2.83 s out each; outputs distinct per voice; Node/Python skye outputs byte-identical — mechanics checks only, no quality claim); phase 7's LibriSpeech Skye verification (RTF 0.54–0.67) is recorded in docs/embeddings.md. The unrelated Beatrice "skye" voice (a speaker index in the Beatrice/Flamingo pack) is a different embedding space and is not used.

### Binary loading and platform conventions

The addon is located in this order (an explicit override must exist, otherwise resolution fails with a clear error naming the path):

1. `options.addon` argument;
2. `$CHELSEA_ADDON`;
3. `prebuilds/linux-x64-glibc/chelsea_node.node` (Linux + glibc suffix convention);
4. `prebuilds/<platform>-<arch>/chelsea_node.node`;
5. `build/Release/chelsea_node.node` (package-local build-from-source output);
6. `<package>/chelsea_node.node`.

Only Linux x86_64 is prebuilt here. **There are no prebuilt Windows or Android binaries** — Windows/macOS/other-arch users build from source (below), and Android uses the separate Kotlin/JNI binding (not Node). The Linux prebuild (`prebuilds/linux-x64-glibc/`, gitignored, staged locally) contains only reviewed binaries: `chelsea_node.node`, `libchelsea.so.2`, `libonnxruntime.so.1`, `libonnxruntime_providers_shared.so`, plus `SHA256SUMS` (the `.node` and libraries reference each other via `$ORIGIN` RUNPATH, so the directory is self-contained apart from system libc; pitch DSP is compiled in since phase 10). Phase 8 generalizes the staging slots to `prebuilds/<platform>-<arch>/` for every target in [`docs/distribution.md`](docs/distribution.md) (Linux glibc/musl, macOS, Windows naming, per-slot audit + checksums); targets marked CI-only there have no staged binary in this checkout.

### Building the native module from source

Requires dependencies under `engine/deps/` (ONNX Runtime 1.32.0 `ort132`, `pocketfft`, `rnnoise`, `signalsmith-stretch`, `signalsmith-linear`) — fetch the pinned, checksum-verified set with `bash scripts/fetch-deps.sh --tag <your-tag>` (see [`docs/distribution.md`](docs/distribution.md) for per-platform assets and blockers) — and Node headers (`node_api.h`, from a local Node install):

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
CHELSEA_TEST_MODELS=/path/to/models npm test                      # all suites incl. stream/wav (native tests guarded by the env var)
npm run test:modelfree                                            # loading/model-download/stream/wav without models (native tests skip)
PYTHONPATH=python python3 -m unittest discover -s python/tests -v  # Python (phase 6): model-free (native tests skip without CHELSEA_TEST_MODELS)
node scripts/prepack-audit.cjs                                    # whitelist audit before packing
CHELSEA_TEST_MODELS=/path/to/models node scripts/pack-smoke.cjs   # npm pack → tarball audit → offline install → inference smoke
```

`npm pack` runs the prepack audit first (`scripts/prepack-audit.cjs`): it verifies the `files` whitelist against the actual tree, rejects **any** `.onnx` weight in the tarball (models-v1 release distribution) plus embeddings/caches/symlinks under packed paths, verifies the shipped catalog pins match the approved models-v1 set, limits the prebuild to reviewed binaries, and confirms the MIT license gate (`LICENSE`, Copyright 2026 fox3000foxy), linux/x64/glibc platform metadata, and zero runtime dependencies. Run Phase-3 validation (2026-12-18): 20/20 Node tests pass (close/error/concurrent/parity/loading); legacy `engine/node/smoke.cjs` + `registry_smoke.cjs` pass via the shim (`91200`); `npm pack` + offline install smoke passes (tarball: 10 files, no weights/private data); `index.d.ts` typechecks strict with a consumer sample. Phase-5 validation (2026-12-19, this host, synthetic embeddings only): 44/44 Node tests pass (`npm test` with models, ~17 s wall; loading/errors/lifecycle/parity/concurrent/stream/wav), `npm run typecheck`, `npm run lint`, `npm run check` (Biome), and `npm run pack:check` all pass, and the benchmark + synthetic-labelled example above run clean. Memory audit note: a single native test process previously reached 3066 MiB RSS and never finished (>150 s) while an equivalent probe without assertions passed in 3.4 s at 573 MiB. Root cause was in the test/fixture path, not a native leak: `encodeWav` normalized `-0` to `+0` (`samples[i] || 0`), so decoded WAV differed from the direct baseline at all 12,975 `-0` positions of a 68,640-sample conversion, and `assert.deepEqual`'s failure path tried to diff two 68,640-element typed arrays. Fixed by bit-exact float encoding (`?? 0` in `lib/wav.cjs` and the PCM stream encoder) and bounded first-mismatch assertions in the phase-5 tests (exact `Object.is` parity, O(n) scan, no whole-array diff). After the fix the isolated native WAV test passes in ~4.8 s with 633 MiB peak child RSS, and the full suite's largest single-process peak is ~906 MiB. Phase-6 validation (2026-12-19, this host, synthetic embeddings only, bounded timeouts): Python suites pass model-free (52 tests, 7 native skipped) on Python 3.12 and 3.13, and 59/59 with staged public models (7 native bit-exact parity tests vs the direct frame API, ~13 s); legacy `engine/tests/test_parity.py` passes via the shim (`PASS 91200`); doctests in the Python modules pass; the offline benchmark and both examples run clean (numbers above); wheel/sdist build + `--target` install + installed-package conversion verified — see `python/README.md` and ROADMAP "Phase 6 pass".

**0.1.0 release preparation (2026-12-19):** bundled-model resolution (default `models/` with explicit override), verified model set with per-file licenses/hashes (`models/LICENSES.md`, `docs/model-audit.md` — the undocumented phase-3 DiT/GTM variant is excluded in favor of the published Apache-2.0 conversions, so bundled audio differs slightly from phase-3 local renders; owner re-listening is a release step), phase-11 spin-guard patch applied (`engine/include/engine.hpp`, opt-in threading only; RTF 0.2 research stopped), and npm-pack clean-install validation with actual Skye + sustained streaming. Nothing was committed, pushed, or published (`npm whoami` → 401); the code-license confirmation and publish gate remain the blockers — see ROADMAP "0.1.0 release preparation".

**Models-v1 distribution update (2026-12-19, supersedes the bundled-tarball packaging above):** the 220 MB bundled tarball failed npm publish (HTTP 413), so the five pinned models now ship as GitHub release `models-v1` assets with first-use verified download into `~/.cache/chelsea-core` (catalog + license texts stay in npm; tarball ~17 MB, zero `.onnx` — enforced by the prepack audit). Owner confirmed MIT (Copyright 2026 fox3000foxy) for Chelsea code and approved the pinned models (Record17 +7). Cold-cache fixture download, corrupt-cache repair, offline reuse, clean install, and inference are tested (`test/model-download.test.cjs`, `scripts/pack-smoke.cjs`); the real-release download test and publish itself remain supervisor steps (`docs/release-models.md`). Still nothing committed/pushed/published by this preparation.

## Provenance

Recovered directly from the original Voracle-Private engine at commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`, authored by fox3000foxy, before the transition to Beatrice. Dependency notices are in `THIRD_PARTY_NOTICES.md`; bundled-model licenses and audit evidence are in `models/LICENSES.md` and `docs/model-audit.md`.
