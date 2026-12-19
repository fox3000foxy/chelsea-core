# Optional embedding catalogs and files

Chelsea Core bundles **no voice embeddings**. Phase 7 (2026-12-19)
adds an optional, shared catalog/loader so applications can register
user-supplied 256-dimensional MeanVC2 speaker embeddings from files,
with the same validation semantics in C++, Node.js, Python and
Kotlin. Nothing in this repository contains a real voice embedding;
public CI uses generated synthetic fixtures only.

## Embedding files

One embedding is one file, in exactly one of two formats:

| Format | Extension | Content |
| --- | --- | --- |
| Raw | `.f32` | Little-endian IEEE-754 float32, exactly `dim * 4` bytes (1024 bytes at the current dim 256). |
| NumPy | `.npy` | `.npy` v1/v2, descr `'<f4'`, `fortran_order: False`, shape `(256,)` or `(1, 256)` (what `numpy.save` emits for those arrays). |

Rules enforced identically by the C++ core loader
(`engine/include/embedding_catalog.hpp`, used by every native
binding), `lib/embeddings.cjs`, `python/chelsea_core/embeddings.py`
and `engine/kotlin/EmbeddingCatalog.kt`:

- File size capped at 1 MiB (embedding files are ~1 KiB);
  anything larger, truncated, or with trailing bytes is rejected.
- Dimension must equal the model's expected dimension
  (`chelsea_embedding_dim()`, 256 for the current gtm/dit `{1,256}`
  `spk` inputs — see `engine/include/converter.hpp`).
- Every value must be finite; the first non-finite index is named.
- `.npy` headers are parsed strictly (magic, version, descr,
  fortran order, shape, exact data size). Other extensions (`.bin`,
  `.npz`, …) are rejected.

## Catalog manifest

A catalog is a small JSON file referencing embedding files relative
to the catalog's own directory:

```json
{
  "schema_version": 1,
  "embeddings": [
    {
      "id": "my-voice",
      "file": "voices/my-voice.f32",
      "engine": "meanvc2",
      "dim": 256,
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "license": "who owns this embedding and under what terms (free text)",
      "source": "where it came from (free text)"
    }
  ]
}
```

Validation (complete catalog — schema, every file, every hash —
before anything is registered, so a bad catalog registers nothing):

- `schema_version` must be `1`; 1–1024 entries; unique `id`s.
- `id`: `[a-z0-9][a-z0-9._-]{0,63}`, no `..`.
- `file`: relative `.f32`/`.npy` path, no `..` segment, no
  backslash, ≤ 512 chars. Absolute paths and traversal are rejected.
- `engine`: **must be exactly `"meanvc2"`**. Beatrice weights and
  the Voracle "Flamingo" pack live in a different speaker-embedding
  space (speaker indices into trained `.weights` tables, not
  256-float MeanVC2 vectors) and are rejected rather than silently
  misregistered — see "Provenance findings" below.
- `dim`: must equal the expected dimension (may be omitted, then it
  defaults to the expected 256).
- `sha256`: optional pin (64 lowercase hex of the whole file). When
  present it must match; `requireSha256` / `require_sha256` makes it
  mandatory for every entry.
- `license`, `source`: optional ≤512-char provenance notes without
  control characters. They are **recorded, not enforced** — the
  loader cannot judge rights; catalog authors must (see below).

Registration then delegates per entry: native handles re-load and
re-validate from disk in C++ (`registerEmbeddingFile` /
`register_embedding_file` / `registerEmbeddingFile` /
`chelsea_*_embedding_register_file`); duck-typed handles exposing
only `registerEmbedding(name, values)` receive the values loaded by
the pure-JS/Python/Kotlin layer. Duplicate ids follow the existing
registry rules (`ALREADY_EXISTS` unless `overwrite`).

## API by language

### C ABI (canonical, additive in ABI 1.1)

```c
int chelsea_embedding_load_file(const char* path, float* values_out,
                                size_t dim_out, size_t* dim_required);
int chelsea_embedding_inspect_file(const char* path, char* sha256_out,
                                   size_t sha256_capacity,
                                   size_t* dim_out, size_t* bytes_out);
int chelsea_embedding_register_file(chelsea_handle*, const char* name,
                                    const char* path,
                                    const char* expected_sha256, int overwrite);
int chelsea_audio_embedding_register_file(/* same, audio handle */);
```

Plus the in-repo C++ API in `engine/include/embedding_catalog.hpp`
(`load_embedding_file`, `inspect_embedding_file`,
`validate_catalog_entry`, `register_embedding_file` over
`EmbeddingRegistry`, `sha256_hex`). ABI was bumped 1.0.0 → 1.1.0
(additive symbols only).

### Node.js (`chelsea-core`)

```js
const { loadEmbeddingCatalog, loadEmbeddingFile, inspectEmbeddingFile,
        parseEmbeddingCatalog } = require('chelsea-core');

const info = inspectEmbeddingFile('voices/my-voice.f32'); // { dim, bytes, sha256 }
const loaded = loadEmbeddingFile('voices/my-voice.f32');  // + Float32Array values

const v = await Chelsea.create(models, syntheticEmbedding());
await v.registerEmbeddingFile('my-voice', 'voices/my-voice.f32', { sha256: info.sha256 });
const summary = await loadEmbeddingCatalog(v, 'catalog.json', { requireSha256: true });
await v.selectEmbedding(summary.ids[0]);
```

`Chelsea`/`ChelseaSync` gained `registerEmbeddingFile(name, file,
{ sha256, overwrite })`. `loadEmbeddingCatalog` accepts sync or
async handles. The Node addon also exports native `loadEmbeddingFile`
/ `inspectEmbeddingFile` (same C++ loader); the package-level helpers
are the pure-JS implementations, verified byte-identical on
synthetic fixtures and on the local Skye fixture (below).

### Python (`chelsea_core`)

```python
from chelsea_core import (ChelseaAudio, load_embedding_catalog,
                          load_embedding_file, synthetic_embedding)

loaded = load_embedding_file("voices/my-voice.f32")  # LoadedEmbedding(values=array('f'), ...)
with ChelseaAudio(models, synthetic_embedding()) as eng:
    eng.register_embedding_file("my-voice", "voices/my-voice.f32", sha256=loaded.sha256)
    summary = load_embedding_catalog(eng, "catalog.json", require_sha256=True)
    eng.select_embedding(summary[0].id)
```

`load_embedding_catalog_async` accepts awaitable registrations;
`AsyncChelseaHandle` gained serialized `register_embedding` /
`register_embedding_file` methods for it.

### Kotlin/JNI

```kotlin
val info = inspectEmbeddingFile(File("voices/my-voice.f32")) // pure Kotlin, no native lib needed
val loaded = loadEmbeddingFile(File("voices/my-voice.f32"))
ChelseaAudio(models, syntheticEmbedding()).use { audio ->
    audio.registerEmbeddingFile("my-voice", "voices/my-voice.f32", info.sha256)
    registerCatalogEntry(audio, EmbeddingCatalogEntry(id = "my-voice", file = "voices/my-voice.f32"), baseDir)
}
```

`ChelseaAudio.registerEmbeddingFile(...)` delegates to the native
core. JSON parsing stays with the app layer (Android `org.json`);
this file validates entries and loads files. All Kotlin helpers were
compiled with the embedded Kotlin compiler and run on the host JVM
(pure test `engine/kotlin/host/EmbeddingCatalogHostTest.kt`, native
scenario in `ChelseaHostMain`); this is not an Android build.

## Provenance findings (phase 7 audit)

Searched locally, without copying anything into this repo:

| Candidate | What it is | Verdict |
| --- | --- | --- |
| Public Voracle catalog `voices.json` (fox3000foxy/Voracle, Apache-2.0) lists `voices/skye.f32`, 1024 bytes, sha256 `3542dfa2…e4ad`, engine `meanvc2`, vocoder vocos | Manifest pin for the MeanVC2 Skye embedding | Provenance anchor (below) |
| `project-voicemaude` forks: `catalog/voices/skye.f32` (+ 9 identical copies) | All byte-identical to the pin above: 1024 bytes, 256 LE float32, finite, norm ≈ 2.141 | **The legitimate local Skye fixture** (used locally only) |
| VoiceMaude `MODELS.md` | Documents extraction of the 7 voice `.f32` files from the **published Voracle v1.0.1 APK** (public release asset, sha-verified), matching the public catalog hashes | Corroborates provenance |
| `voracle-repo/models/target.npy` ≡ `models/embeddings/fortune_v20.npy` ≡ `extension/.../fortune.f32` | The private **Fortune** embedding (256-d) | **Excluded.** Never used, dumped, hashed into docs, or committed. Public CI stays synthetic |
| `voracle-unified` Beatrice assets: `speaker_embeddings.bin` (863,232 floats), `voice-catalog.json` (`skye` = speaker index 10), Flamingo pack tooling (`speaker-N.weights`, phone/pitch/vocoder weights) | Beatrice v2 runtime weights — a different embedding space, **not** 256-float MeanVC2 vectors | **Excluded** from MeanVC2 catalogs (`engine: "beatrice"` is rejected). Do not confuse the Beatrice "skye" voice with the MeanVC2 `skye.f32` |
| `/home/lsannier/voracle/bank.npz` | Arrays `X (26012×384), L, E, C, mean, std` — a retrieval/feature bank, not speaker embeddings | Excluded (not 256-d, not an embedding file) |

Compatibility: Chelsea's converter feeds the same `{1,256}` `spk`
input to both `gtm` and `dit`
(`engine/include/converter.hpp`), which is exactly the MeanVC2
speaker-embedding shape `skye.f32` was produced for (public Voracle
catalog: engine `meanvc2`). The local file loads through the new
C++/Node/Python/Kotlin loaders unchanged.

### Rights — local use vs. bundling

- MeanVC2 model weights: Apache-2.0 (upstream HF `ASLP-lab/MeanVC2`,
  per the model NOTICE in the Voracle/VoiceMaude trees). The speaker
  **encoder** used to produce embeddings (WavLM-Large + ECAPA-TDNN)
  is CC BY-SA 3.0.
- VoiceMaude's own licence explicitly does **not** cover voice
  embeddings (`.f32` files "remain under their own licences"; voice
  names/trademarks also excluded). No reviewed document grants a
  redistribution licence for the Skye embedding asset itself, and
  Chelsea Core has no project licence selected yet.

Therefore: the Skye fixture was used **for local inference and
listening checks only** (phase 7 verification below). It is not
bundled, not committed, not referenced by tests or CI, and must not
be redistributed with Chelsea until rights are explicitly reviewed.
Catalogs you ship must record your own `license`/`source` notes and
pin `sha256`; the loader enforces the pin, not the legal claim.

## Local Skye verification (2026-12-19, this machine)

Public speech input: LibriSpeech `test-clean` utterance
`6930-75918-0000.flac` (LibriSpeech is CC BY 4.0), streamed from
OpenSLR `test-clean.tar.gz` (first FLAC member only; downloaded
74,138 bytes, sha256 `9ce35224…ac8a23`), decoded with ffmpeg to
48 kHz mono s16 WAV (3.505 s). Models: the staged public FP32
session directory used since phase 1 (`chelsea-phase3-models`
symlinks into `voracle-repo/models/*.onnx`). Embedding:
`skye.f32` sha256 `3542dfa2…e4ad` (Table above), supplied by path —
no copy made.

Commands (both examples take `--embedding` user-supplied files):

```sh
node examples/convert-wav-to-skye.cjs --models <models> \
  --embedding <local-skye.f32> --input <librispeech.wav> --out skye_node.wav
PYTHONPATH=python CHELSEA_LIB=<libchelsea.so.2> \
  python3 python/examples/convert_wav.py --models <models> \
  --embedding <local-skye.f32> --input <librispeech.wav> --out skye_python.wav
```

Results (single runs, host-load dependent):

| Run | Out | RTF (convert/output) | Peak RSS | Wall |
| --- | --- | --- | --- | --- |
| Node | 213,600 samples / 4.45 s, 427,244 bytes | 0.665 | 405 MiB | 4.40 s |
| Python | **byte-identical file** (same sha256 `ea165c2b…6163f`) | 0.542 | 325 MiB | 3.35 s |

Checks: Node/Python outputs byte-identical (`cmp` clean); a Python
`float32` run decoded back with every sample finite (peak 0.2938,
first-nonfinite = none); pcm16 output peak 0.2938 / RMS ≈ 0.0256
vs input 0.3148 / 0.0294 (sane, clearly converted speech, not
silence or a copy of the input). RTF < 1 means faster than real
time on this host for this sample — a local measurement only, no
comparison to any other engine is made.

Listening files (local, under `$TMPDIR/phase7/` — regenerate with
the commands above; nothing voice-specific is committed):

- Input (LibriSpeech CC BY 4.0): `librispeech_6930-75918-0000_48k.wav`
- Converted to Skye (Node): `skye_node.wav`
- Converted to Skye (Python, byte-identical): `skye_python.wav`
- Converted to Skye (Python float32): `skye_python_f32.wav`

## Tests

- C++: `engine/tests/test_embedding_catalog.cpp` (synthetic files
  generated at runtime; SHA-256 known-answer vectors, `.f32`/`.npy`,
  NaN/wrong-dim/bad-extension/bad-pin/beatrice/traversal rejection,
  registry integration, C ABI probe/inspect). PASS (20 checks).
- Node: `test/embeddings.test.cjs` — model-free pure tests (fake
  handle) always run; native `registerEmbeddingFile` block guarded
  by `CHELSEA_TEST_MODELS`.
- Python: `python/tests/test_embeddings.py` — same split
  (`CHELSEA_TEST_MODELS` + `CHELSEA_LIB`).
- Kotlin: `engine/kotlin/host/EmbeddingCatalogHostTest.kt` (pure,
  host JVM) + `ChelseaHostMain` native scenario (host JVM only;
  Android remains unbuilt — see ROADMAP phase 3).

All fixtures are synthetic and generated in temp directories at run
time. No real embedding (Skye, Fortune, or otherwise) is read by any
test.
