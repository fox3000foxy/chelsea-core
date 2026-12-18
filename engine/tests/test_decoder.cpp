#include "decoder.hpp"

#include <iostream>
#include <fstream>
#include <chrono>
#include <cmath>

template<typename T>
std::vector<T> load(const std::string& path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);

    if (!f)
        throw std::runtime_error("Cannot open " + path);

    auto bytes = f.tellg();
    std::vector<T> data(bytes / sizeof(T));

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

    voracle::Decoder decoder(
        env, "../models", options
    );

    auto mels = load<float>(
        "tests/converter_reference.bin"
    );

    auto ref = load<float>(
        "tests/decoder_reference.bin"
    );

    auto sizes = load<int64_t>(
        "tests/decoder_sizes.bin"
    );

    std::vector<float> result;

    size_t max_history = 0;
    size_t count = mels.size() / (80 * 12);

    bool sizes_ok = sizes.size() == count + 1;

    auto start = std::chrono::steady_clock::now();

    for (size_t i = 0; i < count; ++i) {
        auto begin = mels.begin() + i * 80 * 12;

        std::vector<float> mel(
            begin, begin + 80 * 12
        );

        auto out = decoder.decode(mel);

        sizes_ok = sizes_ok &&
            out.size() == static_cast<size_t>(sizes[i]);

        result.insert(
            result.end(),
            out.begin(),
            out.end()
        );

        max_history = std::max(
            max_history,
            decoder.history.size() / 80
        );
    }

    auto tail = decoder.decode({}, true);

    sizes_ok = sizes_ok &&
        tail.size() == static_cast<size_t>(sizes.back());

    result.insert(
        result.end(),
        tail.begin(),
        tail.end()
    );

    double elapsed = std::chrono::duration<double>(
        std::chrono::steady_clock::now() - start
    ).count();

    std::cout << "Reference samples: " << ref.size() << "\n";
    std::cout << "C++ samples: " << result.size() << "\n";

    if (result.size() != ref.size())
        return 1;

    double error = 0;
    double signal = 0;
    double maxerr = 0;

    for (size_t i = 0; i < ref.size(); ++i) {
        double d = double(result[i]) - ref[i];

        error += d * d;
        signal += double(ref[i]) * ref[i];
        maxerr = std::max(maxerr, std::abs(d));
    }

    double rmse = std::sqrt(error / ref.size());

    double snr = 10 * std::log10(
        signal / std::max(error, 1e-30)
    );

    std::cout << "RMSE: " << rmse << "\n";
    std::cout << "Max error: " << maxerr << "\n";
    std::cout << "SNR: " << snr << " dB\n";
    std::cout << "Processing: " << elapsed << " s\n";
    std::cout << "Decoder RTF: " << elapsed/10.5 << "\n";
    std::cout << "Cursor: " << decoder.cursor << "\n";
    std::cout << "Origin: " << decoder.origin << "\n";
    std::cout << "History frames: "
              << decoder.history.size()/80 << "\n";
    std::cout << "Max history frames: "
              << max_history << "\n";
    std::cout << "Chunk sizes: "
              << (sizes_ok ? "PASS" : "FAIL") << "\n";

    std::ofstream file(
        "tests/decoder_cpp.bin",
        std::ios::binary
    );

    file.write(
        reinterpret_cast<const char*>(result.data()),
        result.size() * sizeof(float)
    );

    bool ok = sizes_ok
        && std::isfinite(rmse)
        && snr > 80;

    std::cout << (ok ? "PASS" : "FAIL") << "\n";

    return ok ? 0 : 1;
}
