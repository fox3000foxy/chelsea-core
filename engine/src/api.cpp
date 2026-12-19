#include "chelsea.h"
#include "builtin_embeddings.hpp"
#include "embedding_catalog.hpp"
#include "embedding_registry.hpp"
#include "engine.hpp"

#include <cmath>
#include <cstring>
#include <exception>
#include <string>
#include <vector>

using chelsea_abi::ApiError;
using chelsea_abi::EmbeddingRegistry;
using chelsea_abi::fail;
using chelsea_abi::kSpeakerEmbeddingDim;
using chelsea_abi::validate_name;
using chelsea_abi::validate_values;

struct chelsea_handle {
    chelsea::Engine engine;
    std::vector<float> output;
    EmbeddingRegistry registry{kSpeakerEmbeddingDim};

    chelsea_handle(
        const char* models,
        const float* target,
        int threads,
        int steps
    ) :
        engine(
            models,
            std::vector<float>(target, target + kSpeakerEmbeddingDim),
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
        return CHELSEA_OK;
    } catch (const ApiError& e) {
        last_error = e.message;
        return e.code;
    } catch (const std::invalid_argument& e) {
        last_error = e.what();
        return CHELSEA_ERR_INVALID_ARGUMENT;
    } catch (const std::exception& e) {
        last_error = e.what();
        return CHELSEA_ERR_INTERNAL;
    } catch (...) {
        last_error = "Unknown native error";
        return CHELSEA_ERR_INTERNAL;
    }
}

static void require(bool valid, const char* message = "Invalid argument") {
    if (!valid)
        fail(CHELSEA_ERR_INVALID_ARGUMENT, message);
}

static void require_finite_samples(const float* input, size_t count) {
    if (count && !input)
        fail(CHELSEA_ERR_INVALID_ARGUMENT, "Input must not be null");
    for (size_t i = 0; i < count; ++i) {
        if (!std::isfinite(input[i]))
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Input samples must be finite (index " +
                    std::to_string(i) + ")");
    }
}

static int string_out(
    const std::string& text,
    char* buffer,
    size_t buffer_size,
    size_t* required_size,
    const char* too_small_message
) {
    if (!buffer && !required_size)
        fail(
            CHELSEA_ERR_INVALID_ARGUMENT,
            "Either a buffer or required_size must be provided");
    int rc = chelsea_abi::copy_string_out(
        text, buffer, buffer_size, required_size);
    if (rc != CHELSEA_OK)
        fail(rc, too_small_message);
    return CHELSEA_OK;
}

extern "C" {

const char* chelsea_version() {
    return "2.9.0";
}

uint32_t chelsea_abi_version() {
    return (static_cast<uint32_t>(CHELSEA_ABI_VERSION_MAJOR) << 16) |
           (static_cast<uint32_t>(CHELSEA_ABI_VERSION_MINOR) << 8) |
           static_cast<uint32_t>(CHELSEA_ABI_VERSION_PATCH);
}

size_t chelsea_embedding_dim() {
    return kSpeakerEmbeddingDim;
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
        require(models, "Models path must not be null");
        require(target, "Target embedding must not be null");
        require(threads > 0, "Threads must be positive");
        require(steps > 0, "Steps must be positive");
        validate_values(
            target, kSpeakerEmbeddingDim, kSpeakerEmbeddingDim, "Target");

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
        require(handle);
        validate_values(
            target, kSpeakerEmbeddingDim, kSpeakerEmbeddingDim, "Target");

        handle->engine.set_target(
            std::vector<float>(target, target + kSpeakerEmbeddingDim)
        );
        handle->registry.clear_selected();

        handle->output.clear();
    });
}

int chelsea_embedding_register(
    chelsea_handle* handle,
    const char* name,
    const float* values,
    size_t dim,
    int overwrite
) {
    return protect([&] {
        require(handle);
        handle->registry.register_embedding(name, values, dim, overwrite != 0);
    });
}

int chelsea_embedding_exists(
    chelsea_handle* handle,
    const char* name
) {
    int result = 0;
    int rc = protect([&] {
        require(handle);
        result = handle->registry.exists(name) ? 1 : 0;
    });
    return rc != CHELSEA_OK ? rc : result;
}

int chelsea_embedding_count(chelsea_handle* handle) {
    int result = 0;
    int rc = protect([&] {
        require(handle);
        result = static_cast<int>(handle->registry.count());
    });
    return rc != CHELSEA_OK ? rc : result;
}

int chelsea_embedding_list(
    chelsea_handle* handle,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
) {
    return protect([&] {
        require(handle);
        string_out(
            handle->registry.listing(),
            buffer, buffer_size, required_size,
            "Embedding list buffer too small");
    });
}

int chelsea_embedding_get(
    chelsea_handle* handle,
    const char* name,
    float* values_out,
    size_t dim_out
) {
    return protect([&] {
        require(handle);
        validate_name(name);
        require(values_out, "Output buffer must not be null");
        if (dim_out != kSpeakerEmbeddingDim)
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Output dimension mismatch: got " +
                    std::to_string(dim_out) + ", expected " +
                    std::to_string(kSpeakerEmbeddingDim));
        auto values = handle->registry.get(name);
        for (size_t i = 0; i < kSpeakerEmbeddingDim; ++i)
            values_out[i] = values[i];
    });
}

int chelsea_embedding_selected(
    chelsea_handle* handle,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
) {
    return protect([&] {
        require(handle);
        string_out(
            handle->registry.selected(),
            buffer, buffer_size, required_size,
            "Selected embedding buffer too small");
    });
}

int chelsea_embedding_remove(
    chelsea_handle* handle,
    const char* name
) {
    return protect([&] {
        require(handle);
        handle->registry.remove(name);
    });
}

int chelsea_embedding_select(
    chelsea_handle* handle,
    const char* name
) {
    return protect([&] {
        require(handle);
        auto values = handle->registry.get(name);
        handle->engine.set_target(values);
        handle->registry.set_selected(name);
        handle->output.clear();
    });
}

int chelsea_embedding_load_file(
    const char* path,
    float* values_out,
    size_t dim_out,
    size_t* dim_required
) {
    return protect([&] {
        if (dim_required)
            *dim_required = kSpeakerEmbeddingDim;
        require(path, "Embedding file path must not be null");
        if (values_out && dim_out != kSpeakerEmbeddingDim)
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Output dimension mismatch: got " +
                    std::to_string(dim_out) + ", expected " +
                    std::to_string(kSpeakerEmbeddingDim));
        auto values = chelsea_abi::load_embedding_file(
            path, kSpeakerEmbeddingDim);
        if (values_out)
            for (size_t i = 0; i < kSpeakerEmbeddingDim; ++i)
                values_out[i] = values[i];
    });
}

int chelsea_embedding_inspect_file(
    const char* path,
    char* sha256_out,
    size_t sha256_capacity,
    size_t* dim_out,
    size_t* bytes_out
) {
    return protect([&] {
        require(path, "Embedding file path must not be null");
        if (sha256_out && sha256_capacity < 65)
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "sha256 output buffer too small (need 65 bytes)");
        auto info = chelsea_abi::inspect_embedding_file(
            path, kSpeakerEmbeddingDim);
        if (dim_out)
            *dim_out = info.dim;
        if (bytes_out)
            *bytes_out = info.bytes;
        if (sha256_out) {
            std::memcpy(sha256_out, info.sha256.c_str(), 65);
        }
    });
}

int chelsea_embedding_register_file(
    chelsea_handle* handle,
    const char* name,
    const char* path,
    const char* expected_sha256,
    int overwrite
) {
    return protect([&] {
        require(handle);
        require(path, "Embedding file path must not be null");
        chelsea_abi::EmbeddingCatalogEntry entry;
        entry.id = name ? name : "";
        entry.file = path;
        entry.sha256 = expected_sha256 ? expected_sha256 : "";
        entry.dim = kSpeakerEmbeddingDim;
        chelsea_abi::register_embedding_file(
            handle->registry, entry, overwrite != 0);
    });
}

size_t chelsea_builtin_embedding_count() {
    return chelsea_abi::builtin_embedding_catalog().size();
}

int chelsea_builtin_embedding_id(
    size_t index,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
) {
    return protect([&] {
        auto catalog = chelsea_abi::builtin_embedding_catalog();
        if (index >= catalog.size())
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Built-in embedding index out of range: got " +
                    std::to_string(index) + ", count " +
                    std::to_string(catalog.size()));
        string_out(
            catalog[index].id, buffer, buffer_size, required_size,
            "Built-in embedding id buffer too small");
    });
}

int chelsea_builtin_embedding_info(
    const char* id,
    char* sha256_out,
    size_t sha256_capacity,
    size_t* dim_out,
    size_t* bytes_out
) {
    return protect([&] {
        require(id, "Built-in embedding id must not be null");
        if (sha256_out && sha256_capacity < 65)
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "sha256 output buffer too small (need 65 bytes)");
        const auto* info = chelsea_abi::find_builtin_embedding(id);
        if (!info)
            fail(
                CHELSEA_ERR_NOT_FOUND,
                std::string("Unknown built-in embedding: ") + id);
        if (dim_out)
            *dim_out = info->dim;
        if (bytes_out)
            *bytes_out = info->bytes;
        if (sha256_out)
            std::memcpy(sha256_out, info->sha256.c_str(), 65);
    });
}

int chelsea_builtin_embedding_load(
    const char* id,
    float* values_out,
    size_t dim_out,
    size_t* dim_required
) {
    return protect([&] {
        if (dim_required)
            *dim_required = kSpeakerEmbeddingDim;
        require(id, "Built-in embedding id must not be null");
        if (values_out && dim_out != kSpeakerEmbeddingDim)
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Output dimension mismatch: got " +
                    std::to_string(dim_out) + ", expected " +
                    std::to_string(kSpeakerEmbeddingDim));
        auto values = chelsea_abi::load_builtin_embedding(id);
        if (values_out)
            for (size_t i = 0; i < kSpeakerEmbeddingDim; ++i)
                values_out[i] = values[i];
    });
}

int chelsea_embedding_register_builtin(
    chelsea_handle* handle,
    const char* id,
    int overwrite
) {
    return protect([&] {
        require(handle);
        require(id, "Built-in embedding id must not be null");
        chelsea_abi::register_builtin_embedding(
            handle->registry, id, overwrite != 0);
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
        require(count <= 2560, "Maximum chunk: 2560");
        require_finite_samples(input, count);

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
