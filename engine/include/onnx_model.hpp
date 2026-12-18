#pragma once

#include <onnxruntime_cxx_api.h>
#include <vector>
#include <filesystem>
#include <string>
#include <cstdint>
#include <stdexcept>

namespace voracle {

class OnnxModel {
public:
    Ort::Session session;
    Ort::MemoryInfo memory;
    std::vector<std::string> input_names;
    std::vector<std::string> output_names;

    OnnxModel(
        Ort::Env& env,
        const std::string& path,
        const Ort::SessionOptions& options
    ) :
        session(env, std::filesystem::u8path(path).c_str(), options),
        memory(Ort::MemoryInfo::CreateCpu(
            OrtArenaAllocator, OrtMemTypeDefault
        ))
    {
        Ort::AllocatorWithDefaultOptions allocator;

        for (size_t i = 0; i < session.GetInputCount(); ++i)
            input_names.emplace_back(
                session.GetInputNameAllocated(i, allocator).get()
            );

        for (size_t i = 0; i < session.GetOutputCount(); ++i)
            output_names.emplace_back(
                session.GetOutputNameAllocated(i, allocator).get()
            );
    }

    template<typename T>
    Ort::Value tensor(
        std::vector<T>& data,
        const std::vector<int64_t>& shape
    ) {
        static T empty{};
        return Ort::Value::CreateTensor<T>(
            memory,
            data.empty() ? &empty : data.data(),
            data.size(),
            shape.data(),
            shape.size()
        );
    }

    std::vector<Ort::Value> run(
        std::vector<Ort::Value>& inputs
    ) {
        if (inputs.size() != input_names.size())
            throw std::runtime_error("Invalid input count");

        std::vector<const char*> in, out;

        for (auto& name : input_names)
            in.push_back(name.c_str());

        for (auto& name : output_names)
            out.push_back(name.c_str());

        return session.Run(
            Ort::RunOptions{nullptr},
            in.data(),
            inputs.data(),
            inputs.size(),
            out.data(),
            out.size()
        );
    }

    static std::vector<float> extract(
        const Ort::Value& value
    ) {
        auto count = value
            .GetTensorTypeAndShapeInfo()
            .GetElementCount();

        if (!count)
            return {};

        const auto* data = value.GetTensorData<float>();

        return {data, data + count};
    }
};

}
