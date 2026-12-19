#pragma once

// Internal (not installed) optional embedding catalog/loader shared by
// the C ABI wrappers. The public surface is the C ABI in chelsea.h /
// chelsea_audio.h (chelsea_embedding_load_file /
// chelsea_embedding_inspect_file / *_embedding_register_file); C++
// callers in this repository may also use this header directly.
//
// An embedding FILE is one of:
//   - raw little-endian float32 (".f32"): exactly dim*4 bytes;
//   - NumPy ".npy" v1/v2 with descr "<f4", fortran_order False and
//     shape (dim,) or (1, dim) (the format numpy.save emits for a
//     (256,) / (1,256) float32 array).
// Files are size-capped (kMaxEmbeddingFileBytes) and every value must
// be finite. Catalog entries reference user-supplied files only; the
// seven allowlisted built-in embeddings (phase 9) are catalogued
// separately in builtin_embeddings.hpp (see docs/embeddings.md).
//
// A catalog ENTRY additionally carries metadata validated here:
//   - id: [a-z0-9][a-z0-9._-]{0,63}, no "..";
//   - engine: must be exactly "meanvc2" (the Chelsea model family).
//     Beatrice/Flamingo weights live in a different embedding space
//     and are rejected rather than silently misused;
//   - dim: must equal the expected speaker-embedding dimension;
//   - sha256: empty (unpinned) or 64 lowercase hex chars; when set it
//     must match the file bytes.

#include "embedding_registry.hpp"

#include <cstddef>
#include <string>
#include <vector>

namespace chelsea_abi {

inline constexpr std::size_t kMaxEmbeddingFileBytes = 1024 * 1024;
inline constexpr std::size_t kMaxCatalogEntries = 1024;

struct EmbeddingFileInfo {
    std::size_t dim = 0;
    std::size_t bytes = 0;
    std::string sha256; // 64 lowercase hex chars of the whole file
};

struct EmbeddingCatalogEntry {
    std::string id;
    std::string file; // path as supplied by the caller/manifest layer
    std::string engine = "meanvc2";
    std::size_t dim = kSpeakerEmbeddingDim;
    std::string sha256; // optional pin; empty = unpinned
    std::string license; // optional rights note (surfaced, not enforced)
    std::string source; // optional provenance note (surfaced, not enforced)
};

// Lowercase hex SHA-256 of a byte buffer (used for file pinning).
std::string sha256_hex(const unsigned char* data, std::size_t len);

// Validate catalog-entry metadata (id/engine/dim/sha shape). Throws
// ApiError with CHELSEA_ERR_INVALID_ARGUMENT on any violation.
void validate_catalog_entry(const EmbeddingCatalogEntry& entry, std::size_t expected_dim);

// Load + validate an embedding file: bounded read, restricted .f32/.npy
// parsing, exact dimension and finite-value checks. Throws ApiError.
std::vector<float> load_embedding_file(const std::string& path, std::size_t expected_dim);

// Like load_embedding_file, but only reports dim/bytes/sha256 (the
// file is still fully parsed and finite-checked).
EmbeddingFileInfo inspect_embedding_file(const std::string& path, std::size_t expected_dim);

// Validate `entry`, load its file, verify the optional sha256 pin and
// register the values under entry.id (registry rules apply: duplicate
// ids need overwrite). Throws ApiError without mutating the registry
// on any validation failure before registration.
void register_embedding_file(
    EmbeddingRegistry& registry,
    const EmbeddingCatalogEntry& entry,
    bool overwrite
);

} // namespace chelsea_abi
