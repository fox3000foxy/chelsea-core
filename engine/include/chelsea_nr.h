#pragma once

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
