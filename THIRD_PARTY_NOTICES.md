# Third-party notices

Chelsea Core code is derived from the original Voracle engine
(fox3000foxy, see `CREDITS.md`) plus the components below. **Code
licenses and model-weight licenses are separate grants**: a code
license listed here never by itself licenses a weight file, and a
weight license in `models/LICENSES.md` never licenses Chelsea code.

Project-license status (owner-confirmed 2026-12-19): Chelsea's own
code is **MIT, Copyright (c) 2026 fox3000foxy** — see `LICENSE`
(declared as `"license": "MIT"` in `package.json`; the prepack audit
fails closed if either drifts). The module-template MIT notice below covers only template-derived files. Publication remains a deliberate manual step requiring
explicit acknowledgement (`scripts/publish-package.sh`,
`docs/release-models.md`) — a process gate, not an open license
question.

Model weights are **not** in the npm tarball (models-v1 split after
the 220 MB / HTTP 413 failure): the five pinned `.onnx` files ship as
GitHub release `models-v1` assets and are fetched on first use into
the per-user cache (SHA-256 verified against `models/catalog.json`).
Their licenses are documented, with full texts shipped in npm, in
`models/LICENSES.md` and `models/licenses/`. Each downloaded weight
keeps its own license below; no weight is covered by the Chelsea MIT
grant.

## ONNX Runtime 1.32.0 — MIT

Copyright (c) Microsoft Corporation. Pinned per-platform release assets
fetched and SHA-256-verified by `scripts/fetch-deps.sh` (digests in
`docs/distribution.md`). The locally pre-existing `ort132` tree differs
from upstream 1.32.0 (API-21 headers); the reproducible reference is
the fetched upstream tree (see `docs/distribution.md`).

> MIT License
>
> Copyright (c) Microsoft Corporation
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

ONNX Runtime additionally bundles many third-party libraries. The
full upstream `ThirdPartyNotices.txt` (v1.32.0, fetched verbatim)
ships in the tarball as `ORT-THIRD-PARTY-NOTICES.txt`.

Provenance finding (2026-12-19, unresolved — documented, not hidden):
the `libonnxruntime.so.1` actually staged in
`prebuilds/linux-x64-glibc/` (sha256
`6c1585d1bbf45b0712ea4a21b705c5fcb4ba04ff2e30f1fbf81a49faf658638f`,
byte-identical to the local `engine/deps/ort132` tree) is the legacy
custom build whose headers report `ORT_API_VERSION 21`, whereas the
pinned upstream 1.32.0 asset
`onnxruntime-linux-x64-1.32.0.tgz` (sha256
`bb169b7e374731730d2ae406fb39de7be4b315f413a9132efe896261c31bb503`, via
`scripts/fetch-deps.sh`) reports API 32 and differs in bytes at the
same size (see `docs/distribution.md` "Provenance finding"). The
shipped notices are therefore the complete upstream 1.32.0 set —
the reproducible reference — but the exact bundled-component list
of the legacy binary cannot be confirmed from the binary alone
(no notice file is embedded in it). Closing this completely means
restaging the prebuild from the pinned upstream build and
re-validating audio; until then the upstream set is included as the
full applicable notice text and this gap stays recorded here and in
`ORT-THIRD-PARTY-NOTICES.txt`.

## pocketfft — BSD-style (header terms retained)

Commit `4d865cba24359b05b37da4e75aee24498c3b78e7`, single header.
Copyright (C) 2010-2024 Max-Planck-Society; Copyright (C) 2019-2020
Peter Bell; odd-sized DCT-IV: Copyright (C) 2003, 2007-14 Matteo
Frigo, Copyright (C) 2003, 2007-14 Massachusetts Institute of
Technology; prev_good_size: Copyright (C) 2024 Tan Ping Liang, Peter
Bell; overflow safeguards: Copyright (C) 2024 Cris Luengo. Authors:
Martin Reinecke, Peter Bell. Redistribution in source and binary forms
is permitted provided the copyright notice, conditions and disclaimer
are retained/reproduced, and neither the copyright holder nor
contributors' names endorse derived products without prior written
permission; software is provided AS IS with the standard disclaimer.
Full text: header of `pocketfft_hdronly.h` in the fetched tree
(`scripts/fetch-deps.sh` verifies its SHA-256:
`518a95c552aeaee352aa30122137cd9e135d23c91e2863d9272aaa758744c86d`).

## RNNoise — BSD 3-clause

Commit `70f1d256acd4b34a572f999a05c87bf00b67730d` (package
`0.2-22-g70f1d25`). Copyright (c) 2007-2017, 2024 Jean-Marc Valin;
Copyright (c) 2023 Amazon; Copyright (c) 2017, Mozilla; Copyright
(c) 2005-2017, Xiph.Org Foundation; Copyright (c) 2003-2004, Mark
Borgerding. Redistribution in source/binary form is permitted with
retention/reproduction of the copyright notice, conditions and
disclaimer, and without using the Xiph.Org Foundation or contributors'
names to endorse derived products; provided AS IS with the standard
disclaimer. Full text: `COPYING` in the fetched tree.

Reproducibility note (unresolved, documented not hidden): the locally
validated Linux x86_64 build links the legacy prebuilt
`.libs/librnnoise.a` (sha256
`ce2d7e8b517cdacc2d764422c3e1e6c407c99ed8b3186b71e48f94f70f9b7b34`),
whose generated-weights source is not in the fetched tree. Builds from
the pinned fetched weights (`model_version`
`0a8755f8e2d834eff6a54714ecc7d75f9932e845df35f8b59bc52a7cfe6e8b37`,
tarball self-verified by upstream `download_model.sh`) are mutually
bit-identical but sound measurably different (pitch-0 pipeline RMSΔ
37.4% vs the legacy archive; see `docs/distribution.md`). The validated
legacy acoustics are therefore retained for the staged Linux prebuild;
from-source/CI builds get the fetched-weights variant. Unifying them
requires recovering/regenerating the legacy generated weights and a
listening re-validation — not done silently here.

## Signalsmith Stretch 1.3.2 + Signalsmith Linear 0.6.6 — MIT

Stretch commit `88061fd4eda56a2353c5d65c74aa3f4ccf76f9da`;
Linear tag 0.6.6 commit `7bb1c8f36794d6980080ce817c91f8da8fe56a66`.
Header-only pitch shifting compiled into `libchelsea` (phase 10
replaced the former GPL Rubber Band dependency).

Signalsmith Stretch:

> MIT License
>
> Copyright (c) 2022 Geraint Luff / Signalsmith Audio Ltd.
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

Signalsmith Linear: same MIT terms, Copyright (c) 2025 Signalsmith
Audio. `LICENSE.txt` files are retained verbatim in the fetched
`engine/deps/signalsmith-{stretch,linear}/` trees.

## torchaudio (fbank mel values) — BSD-2-Clause

The bundled `fbank.onnx` mel filterbank values come from
`torchaudio.compliance.kaldi.fbank`. Full text ships as
`models/licenses/BSD-2-Clause-torchaudio.txt` (Copyright (c) 2017
Facebook Inc. (Soumith Chintala) and contributors, pytorch/audio).

## Model-weight components (see models/LICENSES.md for full texts)

- MeanVC2 weights + kiarina/MeanVC2-ONNX conversion graphs
  (`fbank`, `asr`, `gtm`, `dit`): Apache-2.0. Full text:
  `models/licenses/Apache-2.0.txt`. Authors: Guobin Ma, Yuxuan Xia,
  Yuepeng Jiang, Dake Guo, Hanke Xie, Jingbin Hu, Yanbo Wang, Lei Xie,
  Pengcheng Zhu (ASLP@NPU and collaborators). Conversion by kiarina,
  format change only, no retraining; modified-file notice per
  Apache-2.0 §4(b) is recorded in `models/LICENSES.md`.
- WeNet architecture (Fast-U2++ ASR): Apache-2.0.
- Vocos architecture (not bundled; decoder uses FreeV): MIT,
  Copyright (c) 2023 Charactr Inc. — `models/licenses/MIT-Vocos.txt`.
- FreeV checkpoint weights: Apache-2.0 (HF model card). FreeV code:
  MIT, Copyright (c) 2023 redmist (APNet2 lineage) —
  `models/licenses/MIT-FreeV-code.txt`.
- F5-TTS (DiT backbone architecture attribution via MeanVC2/kiarina
  NOTICE; no F5-TTS code or weights are bundled).

## Built-in embeddings

Seven MeanVC2 `.f32` embeddings ship under `embeddings/builtins/`
(owner-confirmed redistribution, phase 9; no license name asserted).
See `docs/embeddings.md`. They are data files, not covered by the
model-weight licenses above or by any Chelsea code license.

## Template tooling

CI/lint/publish scaffolding adapted from itsrealfortune/module-template
(MIT, Copyright (c) 2026 itsrealfortune), covering template-derived files only. See `CREDITS.md`.

MIT License

Copyright (c) 2026 itsrealfortune

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## System libraries (CLI only, not in the npm package)

`chelsea-cli` (not built for distribution) optionally links system
libsndfile (LGPL) and libsamplerate (BSD). Confirm versions/terms
before shipping any CLI artifact; the npm package does not include them.
