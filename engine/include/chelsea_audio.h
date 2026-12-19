#pragma once

// Chelsea Core — stable C ABI (48 kHz audio pipeline wrapper).
//
// This is the user-facing pipeline used by Node/Python/Kotlin bindings:
// 48 kHz mono in/out, built-in noise reduction / gate / pitch handling.
// See chelsea.h for the shared versioning, error-code, ownership and
// thread-safety rules (include chelsea.h for CHELSEA_* codes).
//
// Contract notes specific to this handle:
// - chelsea_audio_create copies `target` (chelsea_embedding_dim() finite
//   floats); caller keeps ownership of its buffers.
// - chelsea_audio_process accepts exactly 960 mono samples per call and
//   returns borrowed output valid until the next call on the same handle.
// - chelsea_audio_finish drains with 1.2 s of zero padding (including the
//   synthetic tail); calling finish twice returns 0 samples the second
//   time. Reset before reuse after finishing. Configure/target/adaptive/
//   registry selection also clear the finished state.
// - One handle must be used from one thread at a time; distinct handles may
//   be used concurrently. Last-error storage is thread-local.

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct chelsea_audio_handle chelsea_audio_handle;

/* Create a pipeline handle for `models` with a direct target embedding. */
chelsea_audio_handle* chelsea_audio_create(const char* models, const float* target);

/* Destroy a handle. Safe with NULL. */
void chelsea_audio_destroy(chelsea_audio_handle* h);

/* Thread-local last error ("" after success); same codes as chelsea.h. */
const char* chelsea_audio_error(void);

/* Reset all streaming/filter state and clear the finished flag. */
int chelsea_audio_reset(chelsea_audio_handle* h);

/* Steps 1..8, past/future 0..30, finite pitch (|pitch| <= 12), finite strengths. */
int chelsea_audio_configure(chelsea_audio_handle* h, int steps, int past, int future, double pitch, int pre, int post, int vc, float pre_strength, float post_strength);

/* Enable adaptive pitch with a CREPE model path, or disable with NULL. */
int chelsea_audio_adaptive(chelsea_audio_handle* h, const char* model);

/* Direct embedding API: load `target` (chelsea_embedding_dim() finite floats). */
int chelsea_audio_target(chelsea_audio_handle* h, const float* target);

/* Input: exactly 960 mono float samples at 48 kHz. Output valid until next call. */
int chelsea_audio_process(chelsea_audio_handle* h, const float* input, size_t count, const float** output, size_t* output_count);

/* Drain using 1.2 s zero padding; includes synthetic tail. Reset before reuse. */
int chelsea_audio_finish(chelsea_audio_handle* h, const float** output, size_t* output_count);

/*
 * ---------------- Embedding registry (audio handle) ----------------
 * Same semantics as the chelsea_* registry in chelsea.h, scoped to this
 * handle. Direct target calls clear the recorded selection. Removing the
 * selected embedding is rejected until another embedding is selected or the
 * direct target API is used.
 */
int chelsea_audio_embedding_register(chelsea_audio_handle* h, const char* name, const float* values, size_t dim, int overwrite);
int chelsea_audio_embedding_exists(chelsea_audio_handle* h, const char* name);
int chelsea_audio_embedding_count(chelsea_audio_handle* h);
int chelsea_audio_embedding_list(chelsea_audio_handle* h, char* buffer, size_t buffer_size, size_t* required_size);
int chelsea_audio_embedding_get(chelsea_audio_handle* h, const char* name, float* values_out, size_t dim_out);
int chelsea_audio_embedding_selected(chelsea_audio_handle* h, char* buffer, size_t buffer_size, size_t* required_size);
int chelsea_audio_embedding_remove(chelsea_audio_handle* h, const char* name);
int chelsea_audio_embedding_select(chelsea_audio_handle* h, const char* name);

/* Load an embedding file (.f32 raw f32le or restricted .npy; see
 * chelsea.h) and register it under `name`. expected_sha256 may be
 * NULL/"" or a 64-char lowercase hex pin. Same rules as
 * chelsea_audio_embedding_register. */
int chelsea_audio_embedding_register_file(chelsea_audio_handle* h, const char* name, const char* path, const char* expected_sha256, int overwrite);

/* Register a built-in embedding (see chelsea.h "Built-in embedding
 * catalog"; seven allowlisted ids) under its own id. Unknown ids
 * fail with CHELSEA_ERR_NOT_FOUND without mutating the registry. */
int chelsea_audio_embedding_register_builtin(chelsea_audio_handle* h, const char* id, int overwrite);

#ifdef __cplusplus
}
#endif
