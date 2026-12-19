# Model license audit — 0.1.0 release preparation (2026-12-19)

Evidence retained for the bundled-model decision. Method: SHA-256 of
each exact file in `tmp/chelsea-phase3-models/` (symlinks into
`Voracle/voracle-repo/models/`), upstream publisher manifests, and
tensor-by-tensor comparison of ONNX initializers against the named
upstream checkpoints (direct or transposed byte equality). A code
license was never treated as weight permission; each weight needed its
own grant (HF model-card license and/or conversion NOTICE).

## Phase-3 files audited

| file | bytes | sha256 | required? |
| --- | --- | --- | --- |
| fbank.onnx | 907,974 | `ee775a626d6be91fb9b5f74951348e3be8f6bb123c5efb32c7cde8b3fb1b0871` | yes |
| asr.onnx | 75,781,489 | `27b03b3c64ef89d7d0b60e686b62f84ee5ef4f9ca943d1fab6def306721e33d9` | yes |
| gtm.onnx | 17,441,893 | `cd3e111797b4fd6db1776da5b7739f15fd881721cf59df665c1990df0053efba` | yes |
| dit.onnx | 53,572,968 | `2857366c46981d3fd99e3305eedb6f9a6ab14feb62be77dbc1f2296f859a7505` | yes |
| freev.onnx | 73,075,887 | `ace4b57404849c518fe0741522f1d55c2246541508c7493cf71b76b35fa7cc0a` | yes |
| vocos.onnx | 36,489,112 | `f5f08602215204d1da27df5f74939084f0a9f7709fa1a1c976e330fa0391c95d` | no (unused) |
| crepe_tiny.onnx | 1,963,232 | `0caeae073b0ffea9017487c500e3ef48ff0847367d4b49743d7ed4391214d149` | no (optional adaptive) |

Required set from engine code: `encoder.hpp` loads fbank+asr,
`converter.hpp` loads gtm+dit, `decoder.hpp` loads freev. Nothing loads
vocos (only `engine/tests/smoke.cpp` probes it); CREPE is loaded only
when adaptive pitch is explicitly enabled with a user path.

## Verification against upstream checkpoints

Downloaded to scratch (not the repo) and hash-checked against HF LFS
oids: `meanvc2_120ms_40ms.safetensors` sha256 `04ea21a4…`, `…40ms…`
`01caafec…`, `fastu2pp_160ms.pt` `9a372c1b…`, MeanVC2 `vocos.pt`
`df1f2ba9…`, FreeV `freev_g_01000000` `a2e92b9c…`, kiarina
`{fbank,asr,gtm,dit,vocos}.onnx` per `kiarina/MeanVC2-ONNX`
`manifest.json`.

| ONNX file | upstream checkpoint | initializer match | verdict |
| --- | --- | --- | --- |
| phase-3 asr.onnx | MeanVC2 `fastu2pp_160ms.pt` | 230/230 exact | identical to kiarina `asr.onnx` (same sha256) — **bundle** |
| kiarina gtm.onnx | MeanVC2 120ms safetensors | 14/14 exact | **bundle** (published conversion) |
| kiarina dit.onnx | MeanVC2 120ms safetensors | 89/89 exact | **bundle** (published conversion) |
| phase-3 gtm.onnx | MeanVC2 120ms safetensors | 0/14 exact; corr ≥0.991, RMSΔ ~0.2–2.5% | undocumented fine-tune/EMA variant — **excluded** |
| phase-3 dit.onnx | MeanVC2 120ms safetensors | 1/89 exact; corr ≥0.9989 | undocumented fine-tune/EMA variant — **excluded** |
| phase-3 freev.onnx | FreeV `freev_g_01000000` (`generator`) | 100/101 exact (exception: computed `inverse_basis`) | **bundle** |
| phase-3 vocos.onnx | MeanVC2 `vocos.pt` (JIT) | 80/84 exact (exceptions: computed ISTFT constants) | verified but **unused — omitted** |
| phase-3 fbank.onnx | kiarina fbank (torchaudio Kaldi) | window/cos/sin exact; mel Δ ≤7.1e-6 vs kiarina | deterministic constants; **bundle kiarina file** for a single published provenance chain |
| phase-3 crepe_tiny.onnx | torchcrepe tiny (export script in repo) | not tensor-verified | optional only — **excluded** |

The 40ms MeanVC2 checkpoint is uncorrelated with phase-3 gtm/dit
(corr ≈0), confirming the phase-3 variant derives from the 120ms run
but is not a mechanical export of the published checkpoint. Its
training data/steps are undocumented locally, so redistributing it
could not be verified — hence the published kiarina conversions are
bundled instead. This changes converted audio versus the phase-3
local variant; documented in `models/LICENSES.md`, not silent.

Measured bundled-vs-phase3 differences (same Chelsea build, same
inputs; validation renders in scratch `release-validation/`):
LibriSpeech/Skye pitch 0 — 214,080 samples both, phase-3 output
reproduces the phase-11 baseline hash `d0412fad…` exactly, bundled
output RMS 0.053 vs 0.026 (≈+6 dB, log-mel corr 0.98, waveform corr
0.21, peak 0.57 vs 0.29, no clipping). Record17/Skye +7 — bundled RMS
0.078 vs phase-3 0.020 (≈+12 dB, peak 0.78 vs 0.21). The published
weights are therefore **not** a drop-in level match for the
owner-validated phase-3 audio: owner listening re-validation (or an
explicit level/gain decision) is required before publishing.
Alternative for the owner to decide: bundle the phase-3 DiT/GTM as
Apache-2.0 derivatives of MeanVC2 — that preserves validated audio
exactly but needs the owner's written confirmation of the fine-tune's
training-data rights, which is not in the repo. The publish gate
stays closed until that decision is made.

## Weight-specific license evidence

- **MeanVC2 (asr/gtm/dit/vocos weights)**: HF `ASLP-lab/MeanVC2`
  model card `license: apache-2.0` (revision
  `39cdd19522fe896c227da691314d9a0e3b995486`); README: "allows you to
  freely use, modify, and distribute the model" with notice/disclaimer.
  Repo has no LICENSE file (code grant is README-stated) — relied on
  only together with the HF weight license, not alone.
- **kiarina/MeanVC2-ONNX conversions**: NOTICE states conversion
  graphs are Apache-2.0, format change only, no retraining; per-file
  sha256/bytes in its `manifest.json` match the bundled files.
  Speaker-encoder files in that repo are CC BY-SA 3.0 and are *not*
  bundled (Chelsea uses precomputed embeddings).
- **FreeV weights**: HF `Bakerbunker/FreeV_Model_Logs` card
  `license: apache-2.0`. FreeV **code** is MIT (redmist) — recorded as
  provenance only; the weight grant above is what permits bundling.
- **fbank**: torchaudio BSD-2-Clause for mel values; conversion graph
  Apache-2.0 per kiarina NOTICE.
- **Vocos architecture**: MIT (Charactr Inc.) — relevant only if
  vocos were bundled; it is omitted as unused.

## RNNoise provenance note

Legacy prebuilt `.libs/librnnoise.a` sha256 `ce2d7e8b…` (BSD-3,
source commit `70f1d256…`) vs fetched generated weights
(`model_version 0a8755f8…`, self-verified tarball): different
acoustics (37.4% pitch-0 RMSΔ, phases 8–10). Legacy generated-weights
source is missing from both trees (int8 GRU path in the archive vs
float+int8 fetched file). Resolution recorded in
`THIRD_PARTY_NOTICES.md`: keep validated legacy acoustics for the
staged Linux prebuild, document CI/from-source difference, do not
silently switch. Exact blocker: regenerating the legacy weights
requires their original `rnnoise_data.c` (or object extraction +
bit-exact re-verification + listening pass), which is future work.

## Remaining blockers (publish gate unchanged)

1. Chelsea code license: proposed MIT, holder/scope confirmation
   pending — no `license` field added; owner to confirm, then rename
   draft → `LICENSE` and lift the gate deliberately.
2. Owner listening re-validation of bundled (kiarina) DiT/GTM audio vs
   the phase-3 validated render (Skye +7) before publication.
3. npm authentication (`npm whoami` → 401) and the GitHub remote/tag
   flow — preparation only, nothing pushed or published.
4. Platform prebuilds beyond linux-x64-glibc remain CI-only; Android
   still blocked on an ORT Android asset; darwin-x64 has no ORT 1.32
   asset. RNNoise from-source acoustics differ from legacy (above).
