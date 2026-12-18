# Credits

Original Voracle engine by fox3000foxy.

Source: Voracle-Private commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`.

Third-party model and dependency attribution will be documented during the license audit. Preliminary audit (2026-12-18, see ROADMAP.md): ONNX Runtime (MIT), pocketfft (BSD-style), RNNoise (BSD 3-clause); Rubber Band, libsndfile/libsamplerate and model weights remain unresolved.

## Tunnel/template tooling (module-template)

CI workflows, lint/format configuration, contributing/security documents
and the release script in this repository are adapted from
**itsrealfortune/module-template** at commit `6d6c39b`
(https://github.com/itsrealfortune/module-template), MIT License,
Copyright (c) 2026 itsrealfortune. The full MIT text is kept separately
as `LICENSE-MIT` (and included in the npm tarball) so that it applies
only to the template-derived files — it does **not** license the Chelsea
engine or imply a project license for Chelsea as a whole. Adaptations:
publication in `scripts/publish-package.sh` and
`.github/workflows/publish.yml` is gated until the license audit above
is resolved, and an existing release tag is refused rather than deleted.
