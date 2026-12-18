#include "converter.hpp"

#include <iostream>
#include <fstream>
#include <chrono>
#include <cmath>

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

bool compare(
    const std::string& name,
    const std::vector<float>& out,
    const std::vector<float>& ref
) {
    if (out.size() != ref.size() || ref.empty()) {
        std::cerr << name << ": shape mismatch\n";
        return false;
    }

    double error = 0;
    double signal = 0;
    double maxerr = 0;

    for (size_t i = 0; i < ref.size(); ++i) {
        double d = double(out[i]) - ref[i];

        error += d * d;
        signal += double(ref[i]) * ref[i];
        maxerr = std::max(maxerr, std::abs(d));
    }

    double rmse = std::sqrt(error / ref.size());

    double snr = 10 * std::log10(
        signal / std::max(error, 1e-30)
    );

    bool ok = std::isfinite(rmse)
        && (error == 0 || snr > 80);

    std::cout
        << name
        << " | RMSE=" << rmse
        << " | Max=" << maxerr
        << " | SNR=" << snr << " dB"
        << " | " << (ok ? "PASS" : "FAIL")
        << "\n";

    return ok;
}

int main() {
    Ort::Env env(ORT_LOGGING_LEVEL_WARNING, "Voracle");

    Ort::SessionOptions options;
    options.SetIntraOpNumThreads(1);
    options.SetInterOpNumThreads(1);
    options.SetExecutionMode(ORT_SEQUENTIAL);
    options.SetGraphOptimizationLevel(ORT_ENABLE_ALL);

    auto target = load("tests/target.bin");

    voracle::Converter converter(
        env, "../models", options, target, 2
    );

    bool passed = true;

    passed &= compare(
        "GTM K",
        converter.k_mem,
        load("tests/gtm_k_reference.bin")
    );

    passed &= compare(
        "GTM V",
        converter.v_mem,
        load("tests/gtm_v_reference.bin")
    );

    auto conditions = load("tests/encoder_reference.bin");
    auto noise = load("tests/converter_noise.bin");
    auto ref = load("tests/converter_reference.bin");

    size_t count = conditions.size() / (16 * 256);

    std::vector<float> result;

    auto start = std::chrono::steady_clock::now();

    for (size_t i = 0; i < count; ++i) {
        auto begin = conditions.begin() + i * 16 * 256;

        std::vector<float> cond(
            begin,
            begin + 16 * 256
        );

        auto mel = converter.convert(
            cond,
            noise.data() + i * 16 * 80
        );

        result.insert(
            result.end(),
            mel.begin(),
            mel.end()
        );
    }

    double elapsed = std::chrono::duration<double>(
        std::chrono::steady_clock::now() - start
    ).count();

    passed &= compare("DiT Mel", result, ref);

    for (size_t i = 0; i < 8; ++i) {
        passed &= compare(
            "KV " + std::to_string(i),
            converter.kv[i],
            load(
                "tests/kv_reference_"
                + std::to_string(i)
                + ".bin"
            )
        );

        std::cout << "Cache length: "
                  << converter.kv[i].size() / 128
                  << "\n";
    }

    std::cout << "VC offset: " << converter.offset << "\n";
    std::cout << "Processing: " << elapsed << " s\n";
    std::cout << "Converter RTF: " << elapsed / 10.5 << "\n";

    std::cout << (passed ? "PASS" : "FAIL") << "\n";

    return passed ? 0 : 1;
}
