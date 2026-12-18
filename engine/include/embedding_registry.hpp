#pragma once

// Internal (not installed) embedding registry shared by the low-level
// chelsea_handle and the chelsea_audio_handle C ABI wrappers.
// The registry owns copies of registered embeddings. Selecting an embedding
// copies it into the engine, so unregistering never invalidates the
// embedding currently loaded in the engine.

#include "chelsea.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <mutex>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

namespace chelsea_abi {

// Dimension of the speaker embedding input ({1,256} in converter.hpp for
// both the gtm and dit sessions). Exposed publicly via
// chelsea_embedding_dim().
inline constexpr std::size_t kSpeakerEmbeddingDim = 256;

struct ApiError {
    int code;
    std::string message;
};

[[noreturn]] inline void fail(int code, const std::string& message) {
    throw ApiError{code, message};
}

inline void validate_name(const char* name) {
    if (!name || !name[0])
        fail(CHELSEA_ERR_INVALID_ARGUMENT, "Embedding name must be non-empty");
}

inline void validate_values(
    const float* values,
    size_t dim,
    size_t expected_dim,
    const char* what
) {
    if (!values)
        fail(
            CHELSEA_ERR_INVALID_ARGUMENT,
            std::string(what) + " values must not be null");
    if (dim != expected_dim)
        fail(
            CHELSEA_ERR_INVALID_ARGUMENT,
            std::string(what) + " dimension mismatch: got " +
                std::to_string(dim) + ", expected " +
                std::to_string(expected_dim));
    for (size_t i = 0; i < dim; ++i) {
        if (!std::isfinite(values[i]))
            fail(
                CHELSEA_ERR_INVALID_ARGUMENT,
                std::string(what) + " must contain only finite values (index " +
                    std::to_string(i) + ")");
    }
}

class EmbeddingRegistry {
public:
    explicit EmbeddingRegistry(size_t dim) : dim_(dim) {}

    size_t dim() const { return dim_; }

    void register_embedding(
        const char* name,
        const float* values,
        size_t dim,
        bool overwrite
    ) {
        validate_name(name);
        validate_values(values, dim, dim_, name);

        std::lock_guard<std::mutex> lock(mutex_);
        auto it = entries_.find(name);
        if (it != entries_.end() && !overwrite)
            fail(
                CHELSEA_ERR_ALREADY_EXISTS,
                std::string("Embedding already registered: ") + name);
        entries_[name] = std::vector<float>(values, values + dim);
    }

    bool exists(const char* name) const {
        validate_name(name);
        std::lock_guard<std::mutex> lock(mutex_);
        return entries_.find(name) != entries_.end();
    }

    std::vector<float> get(const char* name) const {
        validate_name(name);
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = entries_.find(name);
        if (it == entries_.end())
            fail(
                CHELSEA_ERR_NOT_FOUND,
                std::string("Unknown embedding: ") + name);
        return it->second;
    }

    void remove(const char* name) {
        validate_name(name);
        std::lock_guard<std::mutex> lock(mutex_);
        if (selected_ == name)
            fail(
                CHELSEA_ERR_INVALID_STATE,
                std::string(
                    "Cannot remove the selected embedding; select another "
                    "embedding or use the direct target API first: ") +
                    name);
        auto it = entries_.find(name);
        if (it == entries_.end())
            fail(
                CHELSEA_ERR_NOT_FOUND,
                std::string("Unknown embedding: ") + name);
        entries_.erase(it);
    }

    void set_selected(const char* name) {
        validate_name(name);
        std::lock_guard<std::mutex> lock(mutex_);
        selected_ = name;
    }

    void clear_selected() {
        std::lock_guard<std::mutex> lock(mutex_);
        selected_.clear();
    }

    std::string selected() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return selected_;
    }

    size_t count() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return entries_.size();
    }

    // Sorted, newline-joined names with no trailing newline (empty if none).
    std::string listing() const {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<std::string> names;
        names.reserve(entries_.size());
        for (const auto& entry : entries_)
            names.push_back(entry.first);
        std::sort(names.begin(), names.end());
        std::string out;
        for (size_t i = 0; i < names.size(); ++i) {
            if (i)
                out += '\n';
            out += names[i];
        }
        return out;
    }

private:
    size_t dim_;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, std::vector<float>> entries_;
    std::string selected_;
};

// Two-call string-out helper used for listing/selected:
// - computes required size (including the terminating NUL);
// - if buffer is null, only reports the size and returns OK;
// - if the buffer is too small, reports the size and returns
//   CHELSEA_ERR_INVALID_ARGUMENT without truncating.
inline int copy_string_out(
    const std::string& text,
    char* buffer,
    size_t buffer_size,
    size_t* required_size
) {
    size_t required = text.size() + 1;
    if (required_size)
        *required_size = required;
    if (!buffer)
        return CHELSEA_OK;
    if (buffer_size < required)
        return CHELSEA_ERR_INVALID_ARGUMENT;
    buffer[text.size()] = '\0';
    if (!text.empty())
        std::memcpy(buffer, text.data(), text.size());
    return CHELSEA_OK;
}

} // namespace chelsea_abi
