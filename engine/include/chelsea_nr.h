#pragma once

// Chelsea Core — RNNoise wrapper (unchanged `nr_*`/`rnnoise_*` symbols).
//
// Ownership: nr_create transfers ownership to the caller; release with
// nr_destroy (NULL-safe). Thread safety: one handle per thread at a time;
// distinct handles may run concurrently. Errors: nr_reset/nr_process
// return 0 on success, negative on invalid arguments / frame mismatch.
// nr_set_strength clamps to [0,1] (non-finite input is ignored by clamp
// semantics only for finite ranges; callers should pass finite values).
// nr_frame_size returns the RNNoise frame size (480).

#ifdef __cplusplus
extern "C" {
#endif

void* nr_create(void);

void nr_destroy(void* handle);

int nr_reset(void* handle);

void nr_set_strength(
    void* handle,
    float strength
);

int nr_frame_size(void);

int nr_process(
    void* handle,
    const float* input,
    float* output,
    int samples
);

#ifdef __cplusplus
}
#endif
