#include "chelsea.h"
#include "engine.hpp"

#include <string>
#include <exception>

struct chelsea_handle {
    chelsea::Engine engine;
    std::vector<float> output;

    chelsea_handle(
        const char* models,
        const float* target,
        int threads,
        int steps
    ) :
        engine(
            models,
            std::vector<float>(target, target + 256),
            threads,
            steps
        )
    {}
};

static thread_local std::string last_error;

template<typename F>
static int protect(F&& fn) {
    try {
        last_error.clear();
        fn();
        return 0;
    } catch (const std::exception& e) {
        last_error = e.what();
        return -1;
    } catch (...) {
        last_error = "Unknown native error";
        return -1;
    }
}

static void require(bool valid) {
    if (!valid)
        throw std::invalid_argument("Invalid argument");
}

extern "C" {

const char* chelsea_version() {
    return "2.9.0";
}

const char* chelsea_last_error() {
    return last_error.c_str();
}

chelsea_handle* chelsea_create(
    const char* models,
    const float* target,
    int threads,
    int steps
) {
    chelsea_handle* result = nullptr;

    protect([&] {
        require(models && target && threads > 0 && steps > 0);

        result = new chelsea_handle(
            models, target, threads, steps
        );
    });

    return result;
}

void chelsea_destroy(chelsea_handle* handle) {
    delete handle;
}

int chelsea_reset(
    chelsea_handle* handle,
    uint32_t seed
) {
    return protect([&] {
        require(handle);
        handle->engine.reset(seed);
        handle->output.clear();
    });
}

int chelsea_configure(
    chelsea_handle* handle,
    int steps,
    int past,
    int future
) {
    return protect([&] {
        require(handle);
        handle->engine.configure(steps, past, future);
        handle->output.clear();
    });
}

int chelsea_configure_ex(
    chelsea_handle* handle,
    int steps,
    int past,
    int future,
    int block
) {
    return protect([&] {
        require(handle);
        handle->engine.configure(
            steps, past, future, block
        );
        handle->output.clear();
    });
}

int chelsea_set_target(
    chelsea_handle* handle,
    const float* target
) {
    return protect([&] {
        require(handle && target);

        handle->engine.set_target(
            std::vector<float>(target, target + 256)
        );

        handle->output.clear();
    });
}

int chelsea_process(
    chelsea_handle* handle,
    const float* input,
    size_t count,
    const float** output,
    size_t* output_count
) {
    if (output)
        *output = nullptr;

    if (output_count)
        *output_count = 0;

    return protect([&] {
        require(handle && output && output_count);

        handle->output = handle->engine.process(
            input, count
        );

        *output = handle->output.data();
        *output_count = handle->output.size();
    });
}

int chelsea_flush(
    chelsea_handle* handle,
    const float** output,
    size_t* output_count
) {
    if (output)
        *output = nullptr;

    if (output_count)
        *output_count = 0;

    return protect([&] {
        require(handle && output && output_count);

        handle->output = handle->engine.flush();

        *output = handle->output.data();
        *output_count = handle->output.size();
    });
}

}
