#include <algorithm>
#include <array>
#include <cstddef>
#include <cmath>
#include <new>
#include "rnnoise.h"

struct RNFilter {
    DenoiseState* state;
    float strength = 1.0f;
    float current_strength = 1.0f;

    static constexpr int delay = 960;
    std::array<float, delay> dry{};
    std::size_t cursor = 0;

    RNFilter() : state(rnnoise_create(nullptr)) {}

    ~RNFilter() {
        if (state)
            rnnoise_destroy(state);
    }
};

extern "C" {

void* nr_create() {
    auto* filter = new (std::nothrow) RNFilter();

    if (!filter || !filter->state) {
        delete filter;
        return nullptr;
    }

    return filter;
}

void nr_destroy(void* handle) {
    delete static_cast<RNFilter*>(handle);
}

int nr_reset(void* handle) {
    auto* f = static_cast<RNFilter*>(handle);
    if (!f) return -1;

    auto* state = rnnoise_create(nullptr);
    if (!state) return -2;

    rnnoise_destroy(f->state);
    f->state = state;
    f->dry.fill(0.0f);
    f->cursor = 0;
    f->current_strength = f->strength;

    return 0;
}

void nr_set_strength(void* handle, float strength) {
    auto* f = static_cast<RNFilter*>(handle);

    if (f)
        f->strength = std::clamp(strength, 0.0f, 1.0f);
}

int nr_frame_size() {
    return rnnoise_get_frame_size();
}

int nr_process(
    void* handle,
    const float* input,
    float* output,
    int samples
) {
    auto* f = static_cast<RNFilter*>(handle);

    if (!f || !input || !output)
        return -1;

    constexpr int frame = 480;

    if (samples < 0 || samples % frame != 0)
        return -2;

    if (rnnoise_get_frame_size() != frame)
        return -3;

    float in[frame];
    float filtered[frame];

    for (int pos = 0; pos < samples; pos += frame) {
        for (int i = 0; i < frame; ++i)
            in[i] = input[pos+i] * 32768.0f;

        rnnoise_process_frame(
            f->state, filtered, in
        );

        for (int i = 0; i < frame; ++i) {
            const float dry = f->dry[f->cursor];

            f->dry[f->cursor] = in[i] / 32768.0f;
            f->cursor = (f->cursor + 1) % RNFilter::delay;

            // Smooth strength changes over approximately 10 ms.
            f->current_strength +=
                0.00208116f *
                (f->strength - f->current_strength);

            const float wet = filtered[i] / 32768.0f;
            const float mix = f->current_strength;

            output[pos+i] = std::clamp(
                dry * (1.0f - mix) + wet * mix,
                -1.0f, 1.0f
            );
        }
    }

    return 0;
}

}
