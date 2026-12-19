#pragma once

// Chelsea Core — stable C ABI (low-level streaming engine).
//
// Versioned ABI v1. Bump CHELSEA_ABI_VERSION_MAJOR on any breaking change
// (removed/renamed symbol, changed signature, changed ownership semantics).
// Additive changes bump the minor version only, so callers can feature-test
// with chelsea_abi_version() / CHELSEA_ABI_VERSION_*.
//
// Ownership and lifetime
// ----------------------
// - chelsea_create copies the `target` embedding and duplicates `models`;
//   the caller keeps ownership of its buffers and may free them immediately.
// - Outputs from chelsea_process / chelsea_flush point into handle-owned
//   storage and are valid only until the next call on the same handle
//   (chelsea_process, chelsea_flush, chelsea_reset, chelsea_configure*,
//   chelsea_set_target, registry selection, or chelsea_destroy). Copy the
//   samples if they must outlive the next call.
// - chelsea_last_error() returns a thread-local string valid until the next
//   chelsea_* call on the same thread. chelsea_version() and
//   chelsea_embedding_dim() return static strings/constants.
//
// Errors
// ------
// All functions returning int return CHELSEA_OK (0) on success or one of the
// CHELSEA_ERR_* codes (negative) on failure; inspect chelsea_last_error()
// for a human-readable message. NULL/invalid arguments, wrong embedding
// dimension, and non-finite embedding/input samples are rejected
// (CHELSEA_ERR_INVALID_ARGUMENT) without mutating handle state.
//
// Thread safety
// -------------
// A single handle must be used from one thread at a time (no concurrent
// calls). Distinct handles may be used concurrently on distinct threads;
// last-error storage is thread-local. Registry operations lock internally,
// but engine state (process/flush/reset/configure/target/select) is not
// internally synchronized — serialize calls per handle externally.
//
// Embedding dimension
// -------------------
// The current model pack expects a fixed 256-float speaker embedding
// (gtm/dit input `spk` shape {1,256}); this is exposed at runtime via
// chelsea_embedding_dim() instead of the historical hard-coded length.

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ABI version. */
#define CHELSEA_ABI_VERSION_MAJOR 1
#define CHELSEA_ABI_VERSION_MINOR 2
#define CHELSEA_ABI_VERSION_PATCH 0

/* Error codes returned by int-returning chelsea_* functions. */
#define CHELSEA_OK 0
#define CHELSEA_ERR_INVALID_ARGUMENT (-1)
#define CHELSEA_ERR_INVALID_STATE (-2)
#define CHELSEA_ERR_NOT_FOUND (-3)
#define CHELSEA_ERR_ALREADY_EXISTS (-4)
#define CHELSEA_ERR_INTERNAL (-5)

typedef struct chelsea_handle chelsea_handle;

/* Library version string (static storage; never NULL). */
const char* chelsea_version(void);

/* ABI version packed as (major << 16) | (minor << 8) | patch. */
uint32_t chelsea_abi_version(void);

/* Expected speaker-embedding dimension of the loaded model pack (256). */
size_t chelsea_embedding_dim(void);

/* Thread-local last error message; "" after a successful call. */
const char* chelsea_last_error(void);

/*
 * Create a handle. `models` is a directory containing the ONNX sessions
 * (fbank/asr/gtm/dit/freev/vocos). `target` must have chelsea_embedding_dim()
 * finite floats. Returns NULL on failure (see chelsea_last_error()).
 * Caller owns the handle and must release it with chelsea_destroy().
 */
chelsea_handle* chelsea_create(
    const char* models,
    const float* target,
    int threads,
    int steps
);

/* Destroy a handle. Safe with NULL. Invalidates all borrowed outputs. */
void chelsea_destroy(chelsea_handle* handle);

/* Reset streaming state (encoder/converter/decoder, RNG seeded by `seed`). */
int chelsea_reset(
    chelsea_handle* handle,
    uint32_t seed
);

/*
 * Reconfigure ODE steps / decoder lookahead and reset. `steps` >= 1,
 * `past`/`future` >= 0 (validated).
 */
int chelsea_configure(
    chelsea_handle* handle,
    int steps,
    int past,
    int future
);

/* chelsea_configure plus decoder `block` (>= 1). */
int chelsea_configure_ex(
    chelsea_handle* handle,
    int steps,
    int past,
    int future,
    int block
);

/*
 * Direct embedding API (kept for compatibility): load `target`
 * (chelsea_embedding_dim() finite floats) into the engine and reset.
 * Clears any registry selection recorded for this handle.
 */
int chelsea_set_target(
    chelsea_handle* handle,
    const float* target
);

/*
 * ---------------- Embedding registry ----------------
 * Per-handle registry of named speaker embeddings. The registry owns copies
 * of registered values; select copies the entry into the engine, so removal
 * of a non-selected entry never affects the loaded embedding. Removing the
 * currently selected entry is rejected (CHELSEA_ERR_INVALID_STATE) — select
 * another embedding or use the direct target API first.
 */

/* Register (copy) an embedding. `dim` must equal chelsea_embedding_dim()
 * and all values must be finite. Fails with CHELSEA_ERR_ALREADY_EXISTS if
 * `name` is taken and `overwrite` is 0. */
int chelsea_embedding_register(
    chelsea_handle* handle,
    const char* name,
    const float* values,
    size_t dim,
    int overwrite
);

/* Non-zero (1) if `name` is registered, 0 otherwise, negative on error. */
int chelsea_embedding_exists(
    chelsea_handle* handle,
    const char* name
);

/* Number of registered embeddings, or negative error code. */
int chelsea_embedding_count(chelsea_handle* handle);

/*
 * List registered names (sorted, newline-separated, no trailing newline)
 * using the two-call convention: pass buffer=NULL to learn the required
 * size (including NUL) in *required_size; otherwise buffer_size must be
 * >= *required_size or CHELSEA_ERR_INVALID_ARGUMENT is returned and nothing
 * is written. On success *required_size is set to the bytes written
 * (including the terminating NUL).
 */
int chelsea_embedding_list(
    chelsea_handle* handle,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
);

/* Copy `dim_out` registered values into `values_out` (must hold at least
 * chelsea_embedding_dim() floats). Returns CHELSEA_ERR_NOT_FOUND for an
 * unknown name. */
int chelsea_embedding_get(
    chelsea_handle* handle,
    const char* name,
    float* values_out,
    size_t dim_out
);

/* Currently selected registry name ("" if none/direct target loaded), using
 * the same two-call convention as chelsea_embedding_list. */
int chelsea_embedding_selected(
    chelsea_handle* handle,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
);

/* Remove a registration. Rejected for the selected embedding (see above). */
int chelsea_embedding_remove(
    chelsea_handle* handle,
    const char* name
);

/* Select a registered embedding and load it into the engine (resets). */
int chelsea_embedding_select(
    chelsea_handle* handle,
    const char* name
);

/*
 * ---------------- Built-in embedding catalog (ABI 1.2) ----------------
 * Seven allowlisted MeanVC2 embeddings ship built into the library
 * (skye, sebastien, axel, harper, quinn, justus, solara — the voices
 * pinned by the original public Voracle catalog, each 256 finite
 * float32 values / 1024 raw bytes). Handle-independent accessors:
 * count/id/info/load below. Unknown ids fail with
 * CHELSEA_ERR_NOT_FOUND. See docs/embeddings.md "Built-in catalog"
 * for provenance and the owner-confirmed redistribution permission.
 */

/* Number of built-in embeddings (7). */
size_t chelsea_builtin_embedding_count(void);

/* Built-in id by catalog-order index, using the same two-call
 * convention as chelsea_embedding_list. Out-of-range index fails
 * with CHELSEA_ERR_INVALID_ARGUMENT. */
int chelsea_builtin_embedding_id(
    size_t index,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
);

/* Built-in facts by id. sha256_out (if non-NULL) needs capacity
 * >= 65 and receives the lowercase hex SHA-256 of the raw .f32
 * bytes plus NUL. dim_out / bytes_out are optional out-parameters. */
int chelsea_builtin_embedding_info(
    const char* id,
    char* sha256_out,
    size_t sha256_capacity,
    size_t* dim_out,
    size_t* bytes_out
);

/* Load a built-in embedding by id (same two-call convention as
 * chelsea_embedding_load_file: NULL values_out probes, *dim_required
 * always receives chelsea_embedding_dim()). */
int chelsea_builtin_embedding_load(
    const char* id,
    float* values_out,
    size_t dim_out,
    size_t* dim_required
);

/* Register a built-in embedding under its own id in this handle.
 * Same duplicate/overwrite rules as chelsea_embedding_register;
 * unknown ids fail with CHELSEA_ERR_NOT_FOUND without mutating the
 * registry. */
int chelsea_embedding_register_builtin(
    chelsea_handle* handle,
    const char* id,
    int overwrite
);

/*
 * ---------------- Optional embedding files / catalog ----------------
 * Load a user-supplied embedding FILE (raw little-endian float32
 * ".f32" of exactly chelsea_embedding_dim()*4 bytes, or ".npy" v1/v2
 * with descr '<f4', fortran_order False, shape (dim,) or (1, dim)).
 * Files are size-capped at 1 MiB and must be fully finite. Custom
 * catalogs reference user-supplied files only; the seven built-ins
 * above are the only bundled voice assets. See docs/embeddings.md
 * for the catalog manifest format and rights rules. Handle-independent.
 */

/* Load + validate `path` into values_out. Two-call convention: when
 * values_out is NULL the file is still fully validated and OK is
 * returned; *dim_required (if non-NULL) always receives
 * chelsea_embedding_dim(). A non-NULL values_out requires
 * dim_out == chelsea_embedding_dim(). */
int chelsea_embedding_load_file(
    const char* path,
    float* values_out,
    size_t dim_out,
    size_t* dim_required
);

/* Inspect `path` (parse + finite check) without copying values.
 * sha256_out (if non-NULL) needs sha256_capacity >= 65 and receives
 * the lowercase hex SHA-256 of the whole file plus NUL. dim_out /
 * bytes_out are optional out-parameters. */
int chelsea_embedding_inspect_file(
    const char* path,
    char* sha256_out,
    size_t sha256_capacity,
    size_t* dim_out,
    size_t* bytes_out
);

/* Validate + load `path` and register it under `name` in this handle.
 * expected_sha256 may be NULL/"" (unpinned) or a 64-char lowercase hex
 * pin that must match the file bytes. Same duplicate/overwrite rules
 * as chelsea_embedding_register; failures never mutate the registry. */
int chelsea_embedding_register_file(
    chelsea_handle* handle,
    const char* name,
    const char* path,
    const char* expected_sha256,
    int overwrite
);

/*
 * Feed up to 2560 mono samples (16 kHz engine input) and return borrowed
 * output valid until the next handle call. `input` may be NULL when
 * count == 0. Non-finite samples are rejected.
 */
int chelsea_process(
    chelsea_handle* handle,
    const float* input,
    size_t count,
    const float** output,
    size_t* output_count
);

/* Drain the decoder tail; output valid until the next handle call. */
int chelsea_flush(
    chelsea_handle* handle,
    const float** output,
    size_t* output_count
);

#ifdef __cplusplus
}
#endif
