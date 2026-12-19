#include "chelsea.h"
#include "chelsea_audio.h"
#include "audio_pipeline.hpp"
#include "builtin_embeddings.hpp"
#include "embedding_catalog.hpp"
#include "embedding_registry.hpp"

#include <cmath>
#include <exception>
#include <string>
#include <vector>

using chelsea_abi::ApiError;
using chelsea_abi::EmbeddingRegistry;
using chelsea_abi::fail;
using chelsea_abi::kSpeakerEmbeddingDim;
using chelsea_abi::validate_name;
using chelsea_abi::validate_values;

struct chelsea_audio_handle {
    chelsea::AudioPipeline pipeline;
    std::vector<float> output;
    bool ended = false;
    EmbeddingRegistry registry{kSpeakerEmbeddingDim};

    chelsea_audio_handle(const char* m, const float* t) :
        pipeline(m, {t, t + kSpeakerEmbeddingDim})
    {}
};

static thread_local std::string error;

template<class F>
static int protect_audio(F f) {
    try {
        error.clear();
        f();
        return CHELSEA_OK;
    } catch (const ApiError& e) {
        error = e.message;
        return e.code;
    } catch (const std::invalid_argument& e) {
        error = e.what();
        return CHELSEA_ERR_INVALID_ARGUMENT;
    } catch (const std::exception& e) {
        error = e.what();
        return CHELSEA_ERR_INTERNAL;
    } catch (...) {
        error = "Unknown error";
        return CHELSEA_ERR_INTERNAL;
    }
}

static void check(bool b, const char* message = "Invalid audio argument") {
    if (!b)
        fail(CHELSEA_ERR_INVALID_ARGUMENT, message);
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

const char* chelsea_audio_error() { return error.c_str(); }

chelsea_audio_handle* chelsea_audio_create(const char* m, const float* t) {
    chelsea_audio_handle* h = nullptr;
    protect_audio([&] {
        check(m, "Models path must not be null");
        check(t, "Target embedding must not be null");
        validate_values(
            t, kSpeakerEmbeddingDim, kSpeakerEmbeddingDim, "Target");
        h = new chelsea_audio_handle(m, t);
    });
    return h;
}

void chelsea_audio_destroy(chelsea_audio_handle* h) { delete h; }

int chelsea_audio_reset(chelsea_audio_handle* h) {
    return protect_audio([&] {
        check(h);
        h->pipeline.reset();
        h->output.clear();
        h->ended = false;
    });
}

int chelsea_audio_configure(
    chelsea_audio_handle* h, int steps, int past, int future,
    double pitch, int pre, int post, int vc,
    float a, float b
) {
    return protect_audio([&] {
        check(h && steps >= 1 && steps <= 8 && past >= 0 && past <= 30 &&
              future >= 0 && future <= 30 && std::isfinite(pitch) &&
              std::abs(pitch) <= 12 && std::isfinite(a) &&
              std::isfinite(b),
              "Invalid audio configuration");
        h->pipeline.pre_enabled = pre;
        h->pipeline.post_enabled = post;
        h->pipeline.vc_enabled = vc;
        h->pipeline.strengths(a, b);
        h->pipeline.configure(steps, past, future, pitch);
        h->ended = false;
    });
}

int chelsea_audio_adaptive(chelsea_audio_handle* h, const char* model) {
    return protect_audio([&] {
        check(h);
        if (model)
            h->pipeline.enable_adaptive(model);
        else
            h->pipeline.disable_adaptive();
        h->ended = false;
    });
}

int chelsea_audio_target(chelsea_audio_handle* h, const float* t) {
    return protect_audio([&] {
        check(h);
        validate_values(
            t, kSpeakerEmbeddingDim, kSpeakerEmbeddingDim, "Target");
        h->pipeline.set_target({t, t + kSpeakerEmbeddingDim});
        h->registry.clear_selected();
        h->ended = false;
    });
}

int chelsea_audio_process(
    chelsea_audio_handle* h, const float* x, size_t n,
    const float** y, size_t* count
) {
    if (y) *y = nullptr;
    if (count) *count = 0;
    return protect_audio([&] {
        check(h && x && n == 960 && y && count && !h->ended,
              "Expected a live handle and exactly 960 finite samples");
        for (size_t i = 0; i < n; ++i)
            check(std::isfinite(x[i]),
                  "Input samples must be finite");
        h->output = h->pipeline.process({x, x + n});
        *y = h->output.data();
        *count = h->output.size();
    });
}

int chelsea_audio_finish(
    chelsea_audio_handle* h, const float** y, size_t* count
) {
    if (y) *y = nullptr;
    if (count) *count = 0;
    return protect_audio([&] {
        check(h && y && count);
        h->output.clear();
        if (!h->ended) {
            for (int i = 0; i < 60; ++i) {
                auto a = h->pipeline.process(std::vector<float>(960));
                h->output.insert(h->output.end(), a.begin(), a.end());
            }
            // Phase 10: drain pitch/RNNoise tails exactly once (Signalsmith
            // tail + post-RNNoise remainder frame). At pitch 0 without
            // adaptive this adds exactly 480 samples to the standard
            // streaming-finish total (91200 -> 91680); shifted totals are
            // constant for a given input length. See docs/distribution.md.
            auto tail = h->pipeline.flush();
            h->output.insert(h->output.end(), tail.begin(), tail.end());
            h->ended = true;
        }
        *y = h->output.data();
        *count = h->output.size();
    });
}

int chelsea_audio_embedding_register(
    chelsea_audio_handle* h, const char* name,
    const float* values, size_t dim, int overwrite
) {
    return protect_audio([&] {
        check(h);
        h->registry.register_embedding(name, values, dim, overwrite != 0);
    });
}

int chelsea_audio_embedding_exists(chelsea_audio_handle* h, const char* name) {
    int result = 0;
    int rc = protect_audio([&] {
        check(h);
        result = h->registry.exists(name) ? 1 : 0;
    });
    return rc != CHELSEA_OK ? rc : result;
}

int chelsea_audio_embedding_count(chelsea_audio_handle* h) {
    int result = 0;
    int rc = protect_audio([&] {
        check(h);
        result = static_cast<int>(h->registry.count());
    });
    return rc != CHELSEA_OK ? rc : result;
}

int chelsea_audio_embedding_list(
    chelsea_audio_handle* h, char* buffer,
    size_t buffer_size, size_t* required_size
) {
    return protect_audio([&] {
        check(h);
        string_out(
            h->registry.listing(), buffer, buffer_size, required_size,
            "Embedding list buffer too small");
    });
}

int chelsea_audio_embedding_get(
    chelsea_audio_handle* h, const char* name,
    float* values_out, size_t dim_out
) {
    return protect_audio([&] {
        check(h);
        validate_name(name);
        check(values_out, "Output buffer must not be null");
        if (dim_out != kSpeakerEmbeddingDim)
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Output dimension mismatch: got " +
                    std::to_string(dim_out) + ", expected " +
                    std::to_string(kSpeakerEmbeddingDim));
        auto values = h->registry.get(name);
        for (size_t i = 0; i < kSpeakerEmbeddingDim; ++i)
            values_out[i] = values[i];
    });
}

int chelsea_audio_embedding_selected(
    chelsea_audio_handle* h, char* buffer,
    size_t buffer_size, size_t* required_size
) {
    return protect_audio([&] {
        check(h);
        string_out(
            h->registry.selected(), buffer, buffer_size, required_size,
            "Selected embedding buffer too small");
    });
}

int chelsea_audio_embedding_remove(chelsea_audio_handle* h, const char* name) {
    return protect_audio([&] {
        check(h);
        h->registry.remove(name);
    });
}

int chelsea_audio_embedding_select(chelsea_audio_handle* h, const char* name) {
    return protect_audio([&] {
        check(h);
        auto values = h->registry.get(name);
        h->pipeline.set_target(values);
        h->registry.set_selected(name);
        h->ended = false;
        h->output.clear();
    });
}

int chelsea_audio_embedding_register_file(
    chelsea_audio_handle* h, const char* name, const char* path,
    const char* expected_sha256, int overwrite
) {
    return protect_audio([&] {
        check(h);
        check(path, "Embedding file path must not be null");
        chelsea_abi::EmbeddingCatalogEntry entry;
        entry.id = name ? name : "";
        entry.file = path;
        entry.sha256 = expected_sha256 ? expected_sha256 : "";
        entry.dim = kSpeakerEmbeddingDim;
        chelsea_abi::register_embedding_file(h->registry, entry, overwrite != 0);
    });
}

int chelsea_audio_embedding_register_builtin(
    chelsea_audio_handle* h, const char* id, int overwrite
) {
    return protect_audio([&] {
        check(h);
        check(id, "Built-in embedding id must not be null");
        chelsea_abi::register_builtin_embedding(h->registry, id, overwrite != 0);
    });
}

}
