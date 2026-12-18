# Roadmap

- [ ] Reproduce the upstream engine build and tests with public model fixtures.
- [ ] Audit dependencies, licenses, and source provenance; preserve attribution.
- [ ] Separate streaming inference, DSP and optional audio effects.
- [ ] Define a versioned Chelsea C ABI with explicit ownership, errors, lifecycle and thread-safety contracts.
- [ ] Provide installable CMake targets and shared libraries for Linux, Windows and Android.
- [ ] Validate existing Node.js binding against the stable ABI; add Python and Kotlin/JNI bindings.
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
