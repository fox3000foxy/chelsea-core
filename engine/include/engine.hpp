#pragma once

#include "encoder.hpp"
#include "converter.hpp"
#include "decoder.hpp"

namespace chelsea {

class Engine {
public:
    Ort::Env env;
    Ort::SessionOptions options;

    Encoder encoder;
    Converter converter;
    Decoder decoder;

    static Ort::SessionOptions make_options(int threads) {
        Ort::SessionOptions opts;

        opts.SetIntraOpNumThreads(threads);
        opts.SetInterOpNumThreads(1);
        opts.SetExecutionMode(ORT_SEQUENTIAL);
        opts.SetGraphOptimizationLevel(ORT_ENABLE_ALL);

        // Phase 11: with more than one intra-op thread, idle spinning in
        // the per-session thread pools was measured to be catastrophic
        // (4-5x slower end-to-end, multiple pools spinning while another
        // session computes). Disable spinning unless threads == 1, where
        // the defaults are kept exactly. Threading itself is opt-in via
        // the Engine/AudioPipeline constructors (default remains 1) and
        // was measured bit-identical but not reliably faster on a loaded
        // 4-core host; see phase11 research notes.
        if (threads > 1) {
            opts.AddConfigEntry("session.intra_op.allow_spinning", "0");
            opts.AddConfigEntry("session.inter_op.allow_spinning", "0");
        }

        return opts;
    }

    Engine(
        const std::string& models,
        const std::vector<float>& target,
        int threads = 1,
        int steps = 2
    ) :
        env(ORT_LOGGING_LEVEL_WARNING, "Chelsea"),
        options(make_options(threads)),
        encoder(env, models, options),
        converter(env, models, options, target, steps),
        decoder(env, models, options)
    {}

    void reset(uint32_t seed = 42) {
        encoder.reset();
        converter.reset(seed);
        decoder.reset();
    }

    void configure(
        int steps,
        int past,
        int future,
        int block = 10
    ) {
        if (steps < 1 || past < 0 ||
            future < 0 || block < 1)
            throw std::invalid_argument("Invalid configuration");

        converter.steps = steps;
        decoder.past = past;
        decoder.future = future;
        decoder.block = block;

        reset();
    }

    void set_target(const std::vector<float>& target) {
        converter.set_target(target);
        reset();
    }

    std::vector<float> process(
        const float* input,
        size_t count,
        const float* noise = nullptr,
        size_t noise_blocks = 0,
        size_t* used = nullptr
    ) {
        if (count > 2560)
            throw std::invalid_argument("Maximum chunk: 2560");

        if (count && !input)
            throw std::invalid_argument("Null input");

        if (count)
            encoder.process(input, count);

        std::vector<float> output;
        size_t consumed = 0;

        for (int i = 0; i < 4 && encoder.ready(); ++i) {
            if (noise && consumed >= noise_blocks)
                throw std::runtime_error("Missing test noise");

            auto cond = encoder.consume();

            auto mel = converter.convert(
                cond,
                noise ? noise + consumed * 16 * 80 : nullptr
            );

            ++consumed;

            auto wav = decoder.decode(mel);

            output.insert(
                output.end(),
                wav.begin(),
                wav.end()
            );
        }

        if (used)
            *used = consumed;

        return output;
    }

    std::vector<float> flush() {
        return decoder.decode({}, true);
    }
};

}
