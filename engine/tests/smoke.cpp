#include <filesystem>
#include <iostream>
#include <string>
#include <onnxruntime_cxx_api.h>
#include "pocketfft_hdronly.h"

int main() {
    Ort::Env env(ORT_LOGGING_LEVEL_WARNING, "Chelsea");

    Ort::SessionOptions options;
    options.SetIntraOpNumThreads(1);
    options.SetInterOpNumThreads(1);
    options.SetGraphOptimizationLevel(ORT_ENABLE_ALL);

    std::cout << "ONNX Runtime: "
              << OrtGetApiBase()->GetVersionString()
              << std::endl;

    // Production-required model set (0.1.0 bundled models/). Vocos is
    // unused by the Chelsea pipeline and is not bundled.
    for (const auto* name : {
        "fbank", "asr", "gtm", "dit", "freev"
    }) {
        try {
            std::string path =
                std::string("../models/") + name + ".onnx";

            // ORT's Session path type is wchar_t on Windows and char
            // elsewhere; std::filesystem::u8path(...).c_str() yields
            // the native form on both (same idiom as OnnxModel).
            // A raw path.c_str() fails to compile with MSVC.
            auto ort_path = std::filesystem::u8path(path);
            Ort::Session session(env, ort_path.c_str(), options);

            std::cout << name << ": OK"
                      << " | Inputs: " << session.GetInputCount()
                      << " | Outputs: " << session.GetOutputCount()
                      << std::endl;
        } catch (const Ort::Exception& e) {
            std::cerr << name << ": ERROR: "
                      << e.what() << std::endl;
            return 1;
        }
    }

    std::cout << "PocketFFT: OK\n";
    return 0;
}
