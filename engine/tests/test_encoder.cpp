#include "encoder.hpp"

#include <iostream>
#include <fstream>
#include <chrono>
#include <cmath>
#include <algorithm>

std::vector<float> load(const std::string& path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);

    if (!f)
        throw std::runtime_error("Cannot open " + path);

    auto bytes = f.tellg();
    std::vector<float> data(bytes / sizeof(float));

    f.seekg(0);
    f.read(
        reinterpret_cast<char*>(data.data()),
        bytes
    );

    return data;
}

int main() {
    Ort::Env env(ORT_LOGGING_LEVEL_WARNING, "Voracle");

    Ort::SessionOptions options;
    options.SetIntraOpNumThreads(1);
    options.SetInterOpNumThreads(1);
    options.SetExecutionMode(ORT_SEQUENTIAL);
    options.SetGraphOptimizationLevel(ORT_ENABLE_ALL);

    voracle::Encoder encoder(env, "../models", options);

    auto input = load("tests/encoder_input.bin");
    auto ref = load("tests/encoder_reference.bin");

    std::vector<float> result;

    auto start = std::chrono::steady_clock::now();

    for (size_t i = 0; i < input.size(); i += 2560) {
        encoder.process(
            input.data() + i,
            std::min<size_t>(2560, input.size() - i)
        );

        for (int j = 0; j < 4 && encoder.ready(); ++j) {
            auto cond = encoder.consume();

            result.insert(
                result.end(),
                cond.begin(),
                cond.end()
            );
        }
    }

    double elapsed = std::chrono::duration<double>(
        std::chrono::steady_clock::now() - start
    ).count();

    std::cout << "Reference: " << ref.size() << "\n";
    std::cout << "C++: " << result.size() << "\n";
    std::cout << "ASR offset: " << encoder.offset << "\n";
    std::cout << "Remaining BN: " << encoder.bn.size()/256 << "\n";

    if (result.size() != ref.size()) {
        std::cerr << "Shape mismatch\n";
        return 1;
    }

    double error = 0;
    double signal = 0;
    double maxerr = 0;
    double dot = 0;
    double power = 0;

    for (size_t i = 0; i < ref.size(); ++i) {
        double d = double(result[i]) - ref[i];

        error += d * d;
        signal += double(ref[i]) * ref[i];
        power += double(result[i]) * result[i];
        dot += double(result[i]) * ref[i];

        maxerr = std::max(maxerr, std::abs(d));
    }

    double rmse = std::sqrt(error / ref.size());
    double cosine = dot / std::sqrt(signal * power);

    double snr = 10 * std::log10(
        signal / std::max(error, 1e-30)
    );

    double rtf = elapsed / (input.size() / 16000.0);

    bool ok = std::isfinite(rmse)
        && std::isfinite(cosine)
        && snr > 80
        && cosine > 0.99999;

    std::cout << "RMSE: " << rmse << "\n";
    std::cout << "Max error: " << maxerr << "\n";
    std::cout << "Cosine: " << cosine << "\n";
    std::cout << "SNR: " << snr << " dB\n";
    std::cout << "Processing: " << elapsed << " s\n";
    std::cout << "Encoder RTF: " << rtf << "\n";
    std::cout << (ok ? "PASS" : "FAIL") << "\n";

    return ok ? 0 : 1;
}
