#pragma once

// Internal (not installed) built-in embedding catalog (phase 9).
//
// Exactly seven allowlisted MeanVC2 speaker embeddings ship with
// Chelsea Core as built-ins: skye, sebastien, axel, harper, quinn,
// justus and solara (the voices pinned by the original public Voracle
// catalog `voices.json`, engine "meanvc2", 256-dimensional raw f32le
// `.f32` files of 1024 bytes each). The bytes are embedded in
// `engine/src/builtin_embeddings.cpp` (generated from
// `embeddings/builtins/` by `scripts/generate-builtin-embeddings.cjs`;
// that directory is the canonical data copy and is also shipped in the
// Node/Python packages). No other voice asset is built in: the private
// Fortune embedding and all Beatrice/Flamingo-pack weights are
// excluded (different embedding space / private). Custom embedding
// files and catalogs remain supported via `embedding_catalog.hpp`.
//
// The public surface is the C ABI in chelsea.h / chelsea_audio.h
// (`chelsea_builtin_embedding_*`,
// `chelsea_*_embedding_register_builtin`, ABI 1.2); C++ callers in
// this repository may also use this header directly. Every load
// re-validates dimension + finiteness and re-checks the SHA-256 pin
// of the embedded bytes, so a corrupted build fails loudly instead
// of silently registering wrong values. See docs/embeddings.md
// "Built-in catalog" for provenance and the owner-confirmed
// redistribution permission (no license name is asserted there).

#include "embedding_registry.hpp"

#include <cstddef>
#include <string>
#include <vector>

namespace chelsea_abi {

struct BuiltinEmbeddingInfo {
    std::string id;
    std::size_t dim = kSpeakerEmbeddingDim;
    std::size_t bytes = 0;
    std::string sha256; // 64 lowercase hex chars of the raw .f32 bytes
};

// All built-ins in catalog order (the order of the public Voracle
// catalog: skye, sebastien, axel, harper, quinn, justus, solara).
std::vector<BuiltinEmbeddingInfo> builtin_embedding_catalog();

// Lookup by exact id; nullptr when unknown.
const BuiltinEmbeddingInfo* find_builtin_embedding(const std::string& id);

// Load + validate one built-in embedding by id. Throws ApiError with
// CHELSEA_ERR_NOT_FOUND for an unknown id (INVALID_ARGUMENT for an
// empty id, INTERNAL if the embedded bytes fail their pin check).
std::vector<float> load_builtin_embedding(const std::string& id);

// Load one built-in and register it under its own id (registry rules
// apply: duplicate ids need overwrite). Failures never mutate the
// registry before registration.
void register_builtin_embedding(
    EmbeddingRegistry& registry,
    const std::string& id,
    bool overwrite
);

} // namespace chelsea_abi
