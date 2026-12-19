# Bundled model licenses (chelsea-core 0.1.0)

This file covers **only the ONNX model weights**. It does not license
the Chelsea Core code (MIT, Copyright (c) 2026 fox3000foxy — see
`LICENSE` and `THIRD_PARTY_NOTICES.md`), and no code license below
licenses these weights. Each weight file keeps the license of the work
it was converted from.

Distribution (models-v1 split, 0.1.0): the `.onnx` files are **not**
in the npm tarball (the 220 MB bundled tarball exceeded npm's publish
size limit, HTTP 413). They ship as assets of the GitHub release
`models-v1` (`fox3000foxy/chelsea-core`) and are downloaded on first
use into `~/.cache/chelsea-core/models-v1/` (respecting
`$XDG_CACHE_HOME`), verified against the pins in `models/catalog.json`.
This file, the catalog, and the full license texts in
`models/licenses/` **do** ship in npm. Cached copies remain under the
licenses below. The owner approved these five pinned files (including
the Record17 +7 listening validation) as the `models-v1` assets.

Verification method (2026-12-19 audit, evidence in `docs/model-audit.md`):
every bundled file's SHA-256 was checked against its upstream publisher's
manifest, and its ONNX initializers were compared tensor-by-tensor
(direct or transposed) against the upstream checkpoint named below.
Attribution alone was never treated as permission.

## fbank.onnx — Apache-2.0 conversion graph; BSD-2-Clause mel values

- File: `fbank.onnx`, 908,339 bytes,
  sha256 `ecbe193170abe98a8c0ba9299e8fe21b418145aca924e351c667b9257c3e28c8`
- Source: `kiarina/MeanVC2-ONNX` conversion graph. It computes the
  Kaldi-compatible log-mel features that upstream MeanVC2 gets from
  `torchaudio.compliance.kaldi.fbank`; the mel filterbank values come
  from torchaudio (BSD-2-Clause, Meta Platforms / pytorch-audio
  contributors — see `models/licenses/BSD-2-Clause-torchaudio.txt`).
- The conversion graph itself is distributed by kiarina under
  Apache-2.0 (`models/licenses/Apache-2.0.txt`, kiarina/MeanVC2-ONNX
  NOTICE). The graph contains no learned parameters: window/DFT/mel
  constants only.

## asr.onnx — Apache-2.0 (MeanVC2 weights, Fast-U2++ / WeNet)

- File: `asr.onnx`, 75,781,489 bytes,
  sha256 `27b03b3c64ef89d7d0b60e686b62f84ee5ef4f9ca943d1fab6def306721e33d9`
- Source: kiarina/MeanVC2-ONNX conversion of
  `ASLP-lab/MeanVC2@39cdd19522fe896c227da691314d9a0e3b995486`
  `fastu2pp_160ms.pt`
  (sha256 `9a372c1b7178f564a15da1cd36901d7d0c9081a2fabf53cb6cc0d971deca4928`).
  Only the embedding and the first 6 of the 12 encoder layers used by
  the streaming path are in the graph.
- Weight license: Apache-2.0. Evidence is weight-specific, not merely
  code attribution: the Hugging Face model card for
  `ASLP-lab/MeanVC2` declares `license: apache-2.0` for the repository
  hosting this checkpoint, and the MeanVC2 README states the license
  "allows you to freely use, modify, and distribute the model" subject
  to including the copyright notice and disclaimer. The Fast-U2++
  architecture is WeNet (Apache-2.0, wenet-e2e/wenet).
- Tensor verification: 230/230 ONNX initializers are byte-identical to
  tensors (or their transposes) in `fastu2pp_160ms.pt`.

## gtm.onnx / dit.onnx — Apache-2.0 (MeanVC2 120ms+40ms weights)

- `gtm.onnx`: 17,441,893 bytes,
  sha256 `f03ff1e9da3c373445f7518fa36fc99980fe4326447235fa89ea1923f57ee224`
- `dit.onnx`: 53,572,968 bytes,
  sha256 `6e56208ad1de532ffac9c0fc622049049908096dabb1b9816e9ded45a505dce3`
- Source: kiarina/MeanVC2-ONNX conversions of
  `ASLP-lab/MeanVC2@39cdd19522fe896c227da691314d9a0e3b995486`
  `meanvc2_120ms_40ms.safetensors`
  (sha256 `04ea21a4fb55400469e6004ae842c3e7f059f759e92946fb95123418cad5d818`).
  The conversion changes format only; it does not retrain anything
  (kiarina/MeanVC2-ONNX NOTICE). DiT backbone builds on F5-TTS
  (SWivid/F5-TTS); architecture attribution is in the kiarina NOTICE.
- Weight license: Apache-2.0 on the same weight-specific evidence as
  `asr.onnx` above (HF model-card license + README distribution grant).
  Full text: `models/licenses/Apache-2.0.txt`. NOTICE changes must be
  marked (Apache-2.0 §4(b)): Chelsea bundles the unmodified kiarina
  FP32 conversion graphs for these two files; the only change from the
  upstream safetensors is the documented ONNX format conversion by
  kiarina, retained here verbatim.
- Tensor verification: `gtm.onnx` 14/14 and `dit.onnx` 89/89
  initializers byte-identical to safetensors tensors (or transposes).
- **Excluded variant:** the Voracle-repo `dit.onnx`/`gtm.onnx` staged
  during phase-3 development (sha256 `2857366c…` / `cd3e1117…`, same
  sizes) are *not* these files: their tensors correlate >0.999 with
  this checkpoint but differ by ~1–2% RMS, i.e. an undocumented
  fine-tune/EMA variant. Because its exact training provenance is not
  documented, it is not bundled. Distributing the published conversion
  changes converted audio versus the phase-3 local variant (same
  architecture, counts and interfaces) — measured ≈+6 dB RMS at pitch
  0 and ≈+12 dB at +7 on validation renders (log-mel corr 0.98 at
  pitch 0; see `docs/model-audit.md`). This is intentional and
  documented here, not silent. The owner approved the pinned files
  below as the `models-v1` release assets (Record17 +7 listening
  validation, 2026-12-19).

## freev.onnx — Apache-2.0 (FreeV checkpoint weights)

- File: `freev.onnx`, 73,075,887 bytes,
  sha256 `ace4b57404849c518fe0741522f1d55c2246541508c7493cf71b76b35fa7cc0a`
- Source: ONNX export of `Bakerbunker/FreeV_Model_Logs`
  `freev_g_01000000`
  (sha256 `a2e92b9cb1278f49d41c43f8e05f09f61757e257fc1e63d2f97f4c91f4d45b9c`).
  The Hugging Face model card for that repository declares
  `license: apache-2.0` (weight-specific evidence; the FreeV *code*
  repository is MIT — a different grant for code, retained in
  `models/licenses/MIT-FreeV-code.txt` for provenance; code license
  alone would not have been treated as weight permission).
  FreeV paper/code: Yuanjun Lv et al., "FreeV: Free Lunch For Vocoders
  Through Pseudo Inversed Mel Filter", arXiv:2406.08196;
  code https://github.com/BakerBunker/FreeV (APNet2 lineage, redmist).
- Tensor verification: 100/101 initializers byte-identical to tensors
  in the checkpoint's `generator` state dict. The sole exception,
  `inverse_basis` [513×80], is the computed mel-filter pseudoinverse
  that defines FreeV's input stage — no learned parameters beyond the
  checkpoint.
- Full Apache text: `models/licenses/Apache-2.0.txt`.

## Not bundled

- `vocos.onnx` — verified (same MeanVC2 Apache-2.0 conversion chain;
  Vocos architecture MIT, Charactr Inc., see
  `models/licenses/MIT-Vocos.txt`) but **unused** by Chelsea (the
  decoder uses FreeV), so omitted to keep the package smaller. Only a
  legacy smoke probe referenced it; production inference never loads it.
- `crepe_tiny.onnx` — optional adaptive-pitch model only (explicit
  user path via `adaptive()`), not required for default inference.
  Not tensor-verified in this audit; excluded under the required-only
  rule. Supply your own CREPE ONNX if you need adaptive pitch.
- Speaker-encoder weights (WavLM-Large + ECAPA-TDNN, CC BY-SA 3.0 in
  the kiarina/MeanVC2-ONNX set) are **not** bundled and not needed:
  Chelsea takes pre-computed 256-float embeddings; the seven built-in
  embeddings keep their own owner-confirmed terms (see
  `docs/embeddings.md`).

## Responsible use

MeanVC2/FreeV upstream ask that users obtain proper consent from
individuals whose voices are converted or used as references and not
use the models for impersonation or fraud. Chelsea Core inherits that
guidance; users are responsible for their use cases.
