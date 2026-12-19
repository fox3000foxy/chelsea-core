# Embedding catalogs, files, and built-ins

Chelsea Core ships **seven built-in voice embeddings** (phase 9,
below) and — unchanged from phase 7 — an optional, shared
catalog/loader so applications can also register user-supplied
256-dimensional MeanVC2 speaker embeddings from files, with the
same validation semantics in C++, Node.js, Python and Kotlin.
Public CI exercises the built-ins (hash/finite/dimension checks)
plus generated synthetic custom-catalog fixtures; no other real
voice asset is used.

## Built-in catalog (phase 9)

Exactly seven allowlisted MeanVC2 speaker embeddings ship with
Chelsea Core, in three byte-identical forms:

- canonical data files `embeddings/builtins/<id>.f32` (+
  `catalog.json` pins) at the repository root — shipped in the npm
  package and installed by CMake to `<datadir>/chelsea/embeddings`;
- the same files under `python/chelsea_core/builtins/` — shipped
  in the Python wheel/sdist as package data;
- bytes embedded in `libchelsea`
  (`engine/src/builtin_embeddings.cpp`, generated from the
  canonical files by `scripts/generate-builtin-embeddings.cjs` —
  re-run it after any data change; it fails on any pin mismatch).

| id | file | dim | bytes | sha256 (raw `.f32`) |
| --- | --- | --- | --- | --- |
| skye | `skye.f32` | 256 | 1024 | `3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad` |
| sebastien | `sebastien.f32` | 256 | 1024 | `6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044` |
| axel | `axel.f32` | 256 | 1024 | `be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014` |
| harper | `harper.f32` | 256 | 1024 | `59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4` |
| quinn | `quinn.f32` | 256 | 1024 | `93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050` |
| justus | `justus.f32` | 256 | 1024 | `74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466` |
| solara | `solara.f32` | 256 | 1024 | `c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5` |

These are the voices pinned by the **original public Voracle
catalog** (`catalog/voices.json`, `fox3000foxy/Voracle`,
`engine: "meanvc2"`, vocoder vocos): every file above was verified
byte-for-byte against that catalog's SHA-256/size pins (and against
the local VoiceMaude catalog copies that phase 7 found
byte-identical to the same pins) before inclusion. Excluded, now
and always: the private **Fortune** embedding, all **Beatrice /
Flamingo-pack** weights (a different, speaker-index embedding
space — see "Provenance findings"), and every non-catalog `.f32`
found locally (e.g. jessica, lina, maelle). Packaging audits
(`scripts/prepack-audit.cjs`, `scripts/audit-artifacts.cjs`,
`scripts/pack-smoke.cjs`) enforce the allowlist by name + size +
SHA-256: no other `.f32` may ship. (Since the 0.1.0 release
preparation the five pinned bundled model weights under `models/`
also ship — see `models/LICENSES.md` / `docs/model-audit.md`; no
*other* `.onnx` may ship.)

Access (all forms return the same 256 finite values; unknown ids
fail `NOT_FOUND`):

- **C ABI 1.2** (`chelsea.h`): `chelsea_builtin_embedding_count()`,
  `chelsea_builtin_embedding_id(index, …)` (catalog order, two-call
  strings), `chelsea_builtin_embedding_info(id, …)`,
  `chelsea_builtin_embedding_load(id, …)`, plus
  `chelsea_embedding_register_builtin(handle, id, overwrite)` and
  the audio mirror `chelsea_audio_embedding_register_builtin`.
  C++: `engine/include/builtin_embeddings.hpp`
  (`builtin_embedding_catalog`, `find_builtin_embedding`,
  `load_builtin_embedding`, `register_builtin_embedding`). Every
  load re-checks dimension, finiteness, and the SHA-256 pin.
- **Node**: `listBuiltinEmbeddings()`, `inspectBuiltinEmbedding(id)`,
  `loadBuiltinEmbedding(id)`, `loadBuiltinCatalog(handle, …)`, and
  `registerBuiltinEmbedding(id, { overwrite })` on
  `Chelsea`/`ChelseaSync` (native embedded copy). The addon also
  exports `builtinEmbeddingList()` / `loadBuiltinEmbedding(id)`.
- **Python**: `list_builtin_embeddings()`,
  `inspect_builtin_embedding(id)`, `load_builtin_embedding(id)`,
  `load_builtin_catalog(handle, …)` (+ async variant), and
  `ChelseaAudio.register_builtin_embedding(id, overwrite)`
  (+ `AsyncChelseaHandle` equivalent).
- **Kotlin/JNI**: `BUILTIN_EMBEDDINGS` / `BUILTIN_EMBEDDING_IDS` /
  `builtinEmbedding(id)` (pure manifest data),
  `loadBuiltinEmbedding(id)` and
  `ChelseaAudio.registerBuiltinEmbedding(id, overwrite)` (native
  embedded copy via JNI), plus `registerAllBuiltinEmbeddings`.

Custom registration is unchanged: any `.f32`/`.npy` file or JSON
catalog can still be loaded and registered under any name (next
sections), including under a built-in's id with `overwrite`.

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

### C ABI (canonical, additive in ABIs 1.1 and 1.2)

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

/* Phase 9 built-ins (ABI 1.2): */
size_t chelsea_builtin_embedding_count(void);
int chelsea_builtin_embedding_id(size_t index, char* buffer,
                                 size_t buffer_size, size_t* required_size);
int chelsea_builtin_embedding_info(const char* id, char* sha256_out,
                                   size_t sha256_capacity,
                                   size_t* dim_out, size_t* bytes_out);
int chelsea_builtin_embedding_load(const char* id, float* values_out,
                                   size_t dim_out, size_t* dim_required);
int chelsea_embedding_register_builtin(chelsea_handle*, const char* id, int overwrite);
int chelsea_audio_embedding_register_builtin(/* same, audio handle */);
```

Plus the in-repo C++ APIs in `engine/include/embedding_catalog.hpp`
(`load_embedding_file`, `inspect_embedding_file`,
`validate_catalog_entry`, `register_embedding_file` over
`EmbeddingRegistry`, `sha256_hex`) and
`engine/include/builtin_embeddings.hpp` (built-in catalog/load/
register). ABI was bumped 1.0.0 → 1.1.0 (files, phase 7) → 1.2.0
(built-ins, phase 9), additive symbols only.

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

Phase 9 built-ins:

```js
const { listBuiltinEmbeddings, loadBuiltinEmbedding } = require('chelsea-core');
listBuiltinEmbeddings();              // [{ id: 'skye', dim: 256, bytes: 1024, sha256: '3542dfa2…', … }, …]
const skye = loadBuiltinEmbedding('skye'); // { id, values, dim, bytes, sha256, license, source }
await v.registerBuiltinEmbedding('skye');            // native embedded copy
await loadBuiltinCatalog(v);                         // all seven
```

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

Phase 9 built-ins:

```python
from chelsea_core import (list_builtin_embeddings, load_builtin_embedding,
                          load_builtin_catalog)
infos = list_builtin_embeddings()          # [BuiltinEmbeddingInfo(id='skye', …), …]
skye = load_builtin_embedding("skye")      # LoadedBuiltinEmbedding(values=array('f'), …)
with ChelseaAudio(models, synthetic_embedding()) as eng:
    eng.register_builtin_embedding("skye")   # native embedded copy
    load_builtin_catalog(eng)                # all seven
```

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

Phase 9 built-ins: `BUILTIN_EMBEDDINGS` / `builtinEmbedding(id)`
(pure manifest data) plus native access:

```kotlin
val skye = loadBuiltinEmbedding("skye")     // FloatArray(256), embedded copy via JNI
ChelseaAudio(models, syntheticEmbedding()).use { audio ->
    audio.registerBuiltinEmbedding("skye")  // native embedded copy
    registerAllBuiltinEmbeddings(audio)     // all seven
}
```

## Provenance findings (phase 7 audit; built-ins added in phase 9)

Searched locally (phase 7); the seven catalogued files were then
copied byte-for-byte into `embeddings/builtins/` in phase 9 after
re-verifying every pin:

| Candidate | What it is | Verdict |
| --- | --- | --- |
| Public Voracle catalog `voices.json` (fox3000foxy/Voracle, Apache-2.0) lists seven `voices/<id>.f32` (skye, sebastien, axel, harper, quinn, justus, solara), 1024 bytes each, engine `meanvc2`, vocoder vocos | Manifest pins for the seven MeanVC2 embeddings | **Provenance anchor; the seven built-ins** (table above) |
| `project-voicemaude` forks: `catalog/voices/<id>.f32` for the same seven ids (+ identical copies) | All byte-identical to the pins above: 1024 bytes, 256 LE float32, finite (norms ≈ 2.14–2.56) | Source copies for the built-in files; verified against the catalog before inclusion |
| VoiceMaude `MODELS.md` | Documents extraction of the 7 voice `.f32` files from the **published Voracle v1.0.1 APK** (public release asset, sha-verified), matching the public catalog hashes | Corroborates provenance |
| Other local `.f32` files in the same directories (jessica, lina, maelle, malo, noe, pierre, siwis, tom, tristan, zoe) | 1024-byte files **not** pinned by the public catalog | **Excluded.** Only catalog-pinned ids ship; packaging audits reject any other `.f32` |
| `voracle-repo/models/target.npy` ≡ `models/embeddings/fortune_v20.npy` ≡ `extension/.../fortune.f32` | The private **Fortune** embedding (256-d) | **Excluded.** Never used, copied, dumped, hashed into docs, or committed |
| `voracle-unified` Beatrice assets: `speaker_embeddings.bin` (863,232 floats), `voice-catalog.json` (`skye` = speaker index 10), Flamingo pack tooling (`speaker-N.weights`, phone/pitch/vocoder weights) | Beatrice v2 runtime weights — a different embedding space, **not** 256-float MeanVC2 vectors | **Excluded** from MeanVC2 catalogs (`engine: "beatrice"` is rejected). Do not confuse the Beatrice "skye" voice with the MeanVC2 `skye.f32` |
| `/home/lsannier/voracle/bank.npz` | Arrays `X (26012×384), L, E, C, mean, std` — a retrieval/feature bank, not speaker embeddings | Excluded (not 256-d, not an embedding file) |

Compatibility: Chelsea's converter feeds the same `{1,256}` `spk`
input to both `gtm` and `dit`
(`engine/include/converter.hpp`), which is exactly the MeanVC2
speaker-embedding shape these files were produced for (public
Voracle catalog: engine `meanvc2`). Each built-in loads through the
C++/Node/Python/Kotlin loaders unchanged.

### Rights — owner-confirmed redistribution (phase 9)

- MeanVC2 model weights: Apache-2.0 (upstream HF `ASLP-lab/MeanVC2`,
  per the model NOTICE in the Voracle/VoiceMaude trees). The speaker
  **encoder** used to produce embeddings (WavLM-Large + ECAPA-TDNN)
  is CC BY-SA 3.0. (Upstream context from the phase-7 audit; this
  paragraph asserts no license for the embedding files themselves.)
- VoiceMaude's own licence explicitly does **not** cover voice
  embeddings (`.f32` files "remain under their own licences"; voice
  names/trademarks also excluded), and the public Voracle catalog
  pins the files without stating embedding-asset license terms.
- **Phase 9:** the project owner of the original public Voracle
  embeddings explicitly confirmed redistribution permission for
  these seven files in Chelsea Core (owner confirmation recorded
  2026-12-19 in the phase-9 research note
  `phase9-research/results/embeddings-owner-confirmation.md`, which
  separates these MeanVC2 `.f32` — family A, the bundle candidates
  with the pins in the table above — from family B, the Official
  Flamingo Pack Beatrice `.weights`, excluded here). On that
  basis — and only on that basis — they ship as built-ins. **No
  license name or terms are invented or asserted here**; downstream
  users remain subject to whatever rights attach to the assets.
  Chelsea Core itself still has no project license selected and
  remains unpublished (the model-weight rights tracked in
  `ROADMAP.md` are unaffected by this confirmation).

Custom catalogs you ship must still record your own
`license`/`source` notes and pin `sha256`; the loader enforces the
pin, not the legal claim.

## Local Skye verification (2026-12-19, this machine)

Phase-7 historical run (the same pinned `skye.f32` now ships as a
built-in; `--builtin skye` selects it without a file path):

Public speech input: LibriSpeech `test-clean` utterance
`6930-75918-0000.flac` (LibriSpeech is CC BY 4.0), streamed from
OpenSLR `test-clean.tar.gz` (first FLAC member only; downloaded
74,138 bytes, sha256 `9ce35224…ac8a23`), decoded with ffmpeg to
48 kHz mono s16 WAV (3.505 s). Models: the staged public FP32
session directory used since phase 1 (`chelsea-phase3-models`
symlinks into `voracle-repo/models/*.onnx`). Embedding:
`skye.f32` sha256 `3542dfa2…e4ad` (Table above), supplied by path —
no copy made (at the time; phase 9 copies it into
`embeddings/builtins/` as a built-in).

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
  registry integration, C ABI probe/inspect; plus the phase-9
  built-in section: count/ids/info/load for all seven, embedded ==
  canonical file bytes, unknown-id `NOT_FOUND`, registry duplicate
  handling). PASS (112 checks).
- Node: `test/embeddings.test.cjs` — model-free pure tests (fake
  handle + bundled built-in hashes/finiteness) always run; native
  `registerEmbeddingFile` / `registerBuiltinEmbedding` blocks
  (select + finite frame per built-in) guarded by
  `CHELSEA_TEST_MODELS`.
- Python: `python/tests/test_embeddings.py` — same split
  (`CHELSEA_TEST_MODELS` + `CHELSEA_LIB`), including async built-in
  registration.
- Kotlin: `engine/kotlin/host/EmbeddingCatalogHostTest.kt` (pure
  manifest checks, host JVM) + `ChelseaHostMain` native scenario
  (load/register/select/process per built-in, host JVM only;
  Android remains unbuilt — see ROADMAP phase 3).
- Packaging: `scripts/generate-builtin-embeddings.cjs --check`
  (pins + Python copy identical), `npm run pack:check` (allowlist
  audit), `scripts/pack-smoke.cjs` (tarball contains exactly the
  seven built-ins; installed package lists/loads/registers them),
  Python wheel contents inspection (only the seven `.f32`).

Custom-catalog fixtures remain synthetic and generated in temp
directories at run time. The built-in tests read only the seven
allowlisted files above; Fortune/Beatrice assets are never read.
