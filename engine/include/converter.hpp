#pragma once

#include "onnx_model.hpp"
#include <algorithm>
#include <array>
#include <random>

namespace voracle {

class Converter {
public:
    OnnxModel gtm;
    OnnxModel dit;

    std::vector<float> spk;
    std::vector<float> k_mem;
    std::vector<float> v_mem;
    std::vector<float> noise_cache;

    std::array<std::vector<float>, 8> kv;

    int64_t offset = 0;
    int steps = 2;

    std::mt19937 rng{42};
    std::normal_distribution<float> normal{0, 1};

    Converter(
        Ort::Env& env,
        const std::string& models,
        const Ort::SessionOptions& options,
        const std::vector<float>& target,
        int ode_steps = 2
    ) :
        gtm(env, models + "/gtm.onnx", options),
        dit(env, models + "/dit.onnx", options),
        steps(ode_steps)
    {
        if (steps < 1)
            throw std::invalid_argument("Invalid ODE steps");

        set_target(target);
        reset();
    }

    void set_target(const std::vector<float>& target) {
        if (target.size() != 256)
            throw std::invalid_argument("Invalid speaker embedding");

        spk = target;

        std::vector<Ort::Value> feed;
        feed.push_back(gtm.tensor(spk, {1, 256}));

        auto out = gtm.run(feed);

        k_mem = OnnxModel::extract(out[0]);
        v_mem = OnnxModel::extract(out[1]);
    }

    void reset_kv() {
        offset = 0;

        for (auto& cache : kv)
            cache.clear();
    }

    void reset(uint32_t seed = 42) {
        rng.seed(seed);
        normal.reset();
        noise_cache.clear();
        reset_kv();
    }

    std::vector<float> convert(
        std::vector<float>& cond,
        const float* noise = nullptr
    ) {
        if (cond.size() != 16 * 256)
            throw std::invalid_argument("Invalid condition");

        std::vector<float> x(16 * 80);

        if (noise) {
            std::copy(noise, noise + x.size(), x.begin());
        } else {
            for (auto& value : x)
                value = normal(rng);
        }

        if (!noise_cache.empty())
            std::copy(
                noise_cache.begin(),
                noise_cache.end(),
                x.begin()
            );

        noise_cache.assign(
            x.end() - 4 * 80,
            x.end()
        );

        if (offset >= 4000)
            reset_kv();

        float dt = 1.0f / steps;

        std::vector<int64_t> pos{offset};

        for (int step = 0; step < steps; ++step) {
            double time = 1.0 - double(step) / steps;

            std::vector<float> t{
                static_cast<float>(time)
            };

            std::vector<float> r{
                static_cast<float>(
                    std::max(0.0, time - 1.0 / steps)
                )
            };

            std::vector<Ort::Value> feed;

            feed.push_back(dit.tensor(x, {1, 16, 80}));
            feed.push_back(dit.tensor(t, {1}));
            feed.push_back(dit.tensor(r, {1}));
            feed.push_back(dit.tensor(cond, {1, 16, 256}));
            feed.push_back(dit.tensor(spk, {1, 256}));
            feed.push_back(dit.tensor(k_mem, {1, 32, 256}));
            feed.push_back(dit.tensor(v_mem, {1, 32, 256}));
            feed.push_back(dit.tensor(pos, {}));

            for (auto& cache : kv) {
                int64_t length = cache.size() / (2 * 64);

                feed.push_back(
                    dit.tensor(cache, {1, 2, length, 64})
                );
            }

            auto out = dit.run(feed);

            const float* u = out[0].GetTensorData<float>();

            for (size_t i = 0; i < x.size(); ++i)
                x[i] = x[i] - dt * u[i];

            // Commit uniquement au dernier pas ODE.
            if (step == steps - 1) {
                for (size_t i = 0; i < kv.size(); ++i)
                    kv[i] = OnnxModel::extract(out[i + 1]);
            }
        }

        offset += 12;

        // Transposition [1,16,80] vers [1,80,12].
        std::vector<float> mel(80 * 12);

        for (size_t t = 0; t < 12; ++t)
            for (size_t m = 0; m < 80; ++m)
                mel[m * 12 + t] = x[t * 80 + m];

        return mel;
    }
};

}
