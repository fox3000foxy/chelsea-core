#pragma once

#include "onnx_model.hpp"
#include <algorithm>
#include <cmath>

namespace voracle {

class Encoder {
public:
    OnnxModel fbank;
    OnnxModel asr;

    std::vector<float> samples;
    std::vector<float> frames;
    std::vector<float> att;
    std::vector<float> cnn;
    std::vector<float> previous;
    std::vector<float> bn;

    int64_t offset = 8;

    Encoder(
        Ort::Env& env,
        const std::string& models,
        const Ort::SessionOptions& options
    ) :
        fbank(env, models + "/fbank.onnx", options),
        asr(env, models + "/asr.onnx", options)
    {
        reset();
    }

    void reset() {
        samples.clear();
        frames.clear();
        previous.clear();
        bn.clear();

        att.assign(6 * 4 * 8 * 128, 0);
        cnn.assign(6 * 256 * 8, 0);

        offset = 8;
    }

    void process(const float* input, size_t count) {
        samples.insert(
            samples.end(), input, input + count
        );

        if (samples.size() < 400)
            return;

        size_t n = (samples.size() - 400) / 160 + 1;

        std::vector<float> windows(n * 400);

        for (size_t i = 0; i < n; ++i)
            for (size_t j = 0; j < 400; ++j)
                windows[i * 400 + j] =
                    samples[i * 160 + j] * 32768.0f;

        std::vector<Ort::Value> inputs;

        inputs.push_back(
            fbank.tensor(windows, {
                static_cast<int64_t>(n), 400
            })
        );

        auto output = fbank.run(inputs);
        auto features = OnnxModel::extract(output[0]);

        samples.erase(
            samples.begin(),
            samples.begin() + n * 160
        );

        frames.insert(
            frames.end(),
            features.begin(),
            features.end()
        );

        if (offset >= 4000)
            offset = std::max<int64_t>(8, offset - 4000);

        std::vector<float> encoded;

        while (frames.size() >= 19 * 80) {
            std::vector<float> xs(
                frames.begin(),
                frames.begin() + 19 * 80
            );

            std::vector<int64_t> pos{offset};
            std::vector<int64_t> required{8};

            std::vector<Ort::Value> feed;

            feed.push_back(asr.tensor(xs, {1, 19, 80}));
            feed.push_back(asr.tensor(pos, {}));
            feed.push_back(asr.tensor(required, {}));

            feed.push_back(
                asr.tensor(att, {6, 4, 8, 128})
            );

            feed.push_back(
                asr.tensor(cnn, {6, 1, 256, 8})
            );

            auto result = asr.run(feed);

            auto current = OnnxModel::extract(result[0]);

            att = OnnxModel::extract(result[1]);
            cnn = OnnxModel::extract(result[2]);

            encoded.insert(
                encoded.end(),
                current.begin(),
                current.end()
            );

            frames.erase(
                frames.begin(),
                frames.begin() + 16 * 80
            );

            offset += 4;
        }

        if (encoded.empty())
            return;

        if (!previous.empty())
            encoded.insert(
                encoded.begin(),
                previous.begin(),
                previous.end()
            );

        previous.assign(
            encoded.end() - 256,
            encoded.end()
        );

        size_t length = encoded.size() / 256;

        if (length < 2)
            return;

        for (size_t k = 1; k <= 16; ++k) {
            double pos = double(k) * (length - 1) / 16.0;

            size_t i = static_cast<size_t>(pos);
            size_t j = std::min(i + 1, length - 1);

            float a = static_cast<float>(pos - i);

            for (size_t d = 0; d < 256; ++d)
                bn.push_back(
                    encoded[i * 256 + d] * (1.0f - a)
                    + encoded[j * 256 + d] * a
                );
        }
    }

    bool ready() const {
        return bn.size() >= 16 * 256;
    }

    std::vector<float> consume() {
        if (!ready())
            return {};

        std::vector<float> cond(
            bn.begin(),
            bn.begin() + 16 * 256
        );

        bn.erase(
            bn.begin(),
            bn.begin() + 12 * 256
        );

        return cond;
    }
};

}
