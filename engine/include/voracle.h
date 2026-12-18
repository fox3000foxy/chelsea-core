#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct voracle_handle voracle_handle;

const char* voracle_version(void);
const char* voracle_last_error(void);

voracle_handle* voracle_create(
    const char* models,
    const float* target,
    int threads,
    int steps
);

void voracle_destroy(voracle_handle* handle);

int voracle_reset(
    voracle_handle* handle,
    uint32_t seed
);

int voracle_configure(
    voracle_handle* handle,
    int steps,
    int past,
    int future
);

int voracle_configure_ex(
    voracle_handle* handle,
    int steps,
    int past,
    int future,
    int block
);

int voracle_set_target(
    voracle_handle* handle,
    const float* target
);

int voracle_process(
    voracle_handle* handle,
    const float* input,
    size_t count,
    const float** output,
    size_t* output_count
);

int voracle_flush(
    voracle_handle* handle,
    const float** output,
    size_t* output_count
);

#ifdef __cplusplus
}
#endif
