# Credits

Original Voracle engine by fox3000foxy.

Source: Voracle-Private commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`.

Third-party model and dependency attribution will be documented during the license audit. Preliminary audit (2026-12-18, see ROADMAP.md): ONNX Runtime (MIT), pocketfft (BSD-style), RNNoise (BSD 3-clause); libsndfile/libsamplerate and model weights remain unresolved. (Rubber Band was listed here until phase 10 replaced it — see below.)

Pinned dependency attribution (phase 8, 2026-12-19 — see `docs/distribution.md` for versions and checksums): ONNX Runtime 1.32.0 (MIT, Microsoft) fetched per-platform from the upstream release; pocketfft at commit `4d865cba` (Max-Planck-Society et al., BSD-style header terms retained in the file); RNNoise at commit `70f1d256` (Xiph.Org Foundation / Jean-Marc Valin et al., BSD 3-clause in `COPYING`).

Pitch-shifting attribution (phase 10, 2026-12-19): Signalsmith Stretch at commit `88061fd4eda56a2353c5d65c74aa3f4ccf76f9da` (version 1.3.2; Geraint Luff / Signalsmith Audio Ltd, MIT) and Signalsmith Linear tag 0.6.6 at commit `7bb1c8f36794d6980080ce817c91f8da8fe56a66` (Signalsmith Audio, MIT). Both are header-only, fetched pinned and SHA-256-verified by `scripts/fetch-deps.sh` into `engine/deps/signalsmith-{stretch,linear}/` with their MIT `LICENSE.txt` files retained verbatim; header SHA-256s are recorded in `docs/distribution.md`. This replaces Rubber Band (Particular Programs Ltd, GPL-2.0-or-later), which is no longer a dependency of any Chelsea target.

Built-in speaker embeddings (phase 9, 2026-12-19 — see `docs/embeddings.md`): the seven MeanVC2 embeddings skye, sebastien, axel, harper, quinn, justus and solara, pinned by the original public Voracle catalog (fox3000foxy/Voracle `voices.json`, engine `meanvc2`) and verified byte-for-byte against those pins. The project owner explicitly confirmed redistribution permission for them in Chelsea Core; no license name is asserted for these assets (see `docs/embeddings.md` "Built-in catalog").

Pinned models (0.1.0 models-v1 distribution, 2026-12-19 — see `models/LICENSES.md`, `THIRD_PARTY_NOTICES.md` and `docs/model-audit.md`): MeanVC2 fbank/asr/gtm/dit ONNX conversions by kiarina (Apache-2.0; ASLP-lab MeanVC2 weights, Apache-2.0) and the FreeV vocoder export (Apache-2.0 checkpoint weights, Bakerbunker/FreeV_Model_Logs), all SHA-256-pinned in `models/catalog.json` and tensor-verified against their upstream checkpoints. They ship as GitHub release `models-v1` assets (owner-approved, Record17 +7), not in the npm tarball; catalog + license texts ship in npm. Vocos (unused) and CREPE (optional) are not distributed; the undocumented phase-3 DiT/GTM variant is excluded. Chelsea's own code: MIT, Copyright (c) 2026 fox3000foxy (`LICENSE`).

## Tunnel/template tooling (module-template)

CI workflows, lint/format configuration, contributing/security documents
and the release script in this repository are adapted from
**itsrealfortune/module-template** at commit `6d6c39b`
(https://github.com/itsrealfortune/module-template), MIT License,
Copyright (c) 2026 itsrealfortune. The full MIT text is kept separately
as `LICENSE-MIT` (and included in the npm tarball) so that it applies
only to the template-derived files. Chelsea's own code is separately
MIT-licensed to fox3000foxy in `LICENSE` (owner-confirmed 2026-12-19);
neither license covers the model weights. Adaptations: publication in
`scripts/publish-package.sh` and `.github/workflows/publish.yml`
requires deliberate human acknowledgement, and an existing release tag
is refused rather than deleted.
