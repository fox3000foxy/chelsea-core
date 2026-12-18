# Chelsea Core

A modular voice conversion runtime intended to make real-time voice conversion easier to integrate into other applications.

Chelsea Core originates from the legacy MeanVC2-based engine previously used by [Voracle](https://github.com/fox3000foxy/Voracle).

**Chelsea Core is not the engine currently used by Voracle.** Voracle now uses Beatrice v2.

The goal is to provide a reusable streaming inference and audio processing library, with a stable C API, language bindings and interchangeable model backends and vocoders. MeanVC2 and Vocos are the initial architecture; FreeV and other backends are future integration targets, not verified features of this import.

## Status

Early development. The imported engine retains its original API and build layout. Standalone builds, packaging and bindings must be validated before a release. No model weights or voice embeddings are bundled.

## Provenance

Recovered directly from the original Voracle-Private engine at commit `c69539be29fd7a6b0b3348b5aa5f5fa80d63ad21`, authored by fox3000foxy, before the transition to Beatrice. Third-party dependency and model licensing remains to be audited before public distribution.
