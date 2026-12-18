#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct chelsea_handle chelsea_handle;

const char* chelsea_version(void);
const char* chelsea_last_error(void);

chelsea_handle* chelsea_create(
    const char* models,
    const float* target,
    int threads,
    int steps
);

void chelsea_destroy(chelsea_handle* handle);

int chelsea_reset(
    chelsea_handle* handle,
    uint32_t seed
);

int chelsea_configure(
    chelsea_handle* handle,
    int steps,
    int past,
    int future
);

int chelsea_configure_ex(
    chelsea_handle* handle,
    int steps,
    int past,
    int future,
    int block
);

int chelsea_set_target(
    chelsea_handle* handle,
    const float* target
);

int chelsea_process(
    chelsea_handle* handle,
    const float* input,
    size_t count,
    const float** output,
    size_t* output_count
);

int chelsea_flush(
    chelsea_handle* handle,
    const float** output,
    size_t* output_count
);

#ifdef __cplusplus
}
#endif
