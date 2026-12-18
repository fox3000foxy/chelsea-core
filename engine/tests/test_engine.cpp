#include "engine.hpp"

#include <iostream>
#include <fstream>
#include <chrono>
#include <cmath>
#include <algorithm>
#include <numeric>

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
    auto input = load("tests/encoder_input.bin");
    auto target = load("tests/target.bin");
    auto noise = load("tests/converter_noise.bin");
    auto ref = load("tests/decoder_reference.bin");

    voracle::Engine engine("../models", target);

    // Warmup.
    std::vector<float> silence(2560, 0);

    for (int i = 0; i < 8; ++i)
        engine.process(silence.data(), silence.size());

    engine.reset();

    std::vector<float> result;
    std::vector<double> timings;

    size_t noise_cursor = 0;
    size_t total_noise = noise.size() / (16 * 80);

    double first = -1;

    auto start = std::chrono::steady_clock::now();

    for (size_t i = 0; i < input.size(); i += 2560) {
        size_t count = std::min<size_t>(
            2560, input.size() - i
        );

        size_t used = 0;

        auto t0 = std::chrono::steady_clock::now();

        auto wav = engine.process(
            input.data() + i,
            count,
            noise.data() + noise_cursor * 16 * 80,
            total_noise - noise_cursor,
            &used
        );

        double ms = std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - t0
        ).count();

        timings.push_back(ms);

        noise_cursor += used;

        if (first < 0 && !wav.empty())
            first = (i + count) / 16.0 + ms;

        result.insert(
            result.end(),
            wav.begin(),
            wav.end()
        );
    }

    auto tail = engine.flush();

    result.insert(
        result.end(),
        tail.begin(),
        tail.end()
    );

    double elapsed = std::chrono::duration<double>(
        std::chrono::steady_clock::now() - start
    ).count();

    std::sort(timings.begin(), timings.end());

    double p95 = timings[
        static_cast<size_t>(
            std::ceil(timings.size() * 0.95)
        ) - 1
    ];

    double mean = std::accumulate(
        timings.begin(), timings.end(), 0.0
    ) / timings.size();

    std::cout << "Reference samples: " << ref.size() << "\n";
    std::cout << "C++ samples: " << result.size() << "\n";
    std::cout << "Noise blocks: " << noise_cursor << "\n";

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
    std::cout << "Input RTF: "
              << elapsed / (input.size()/16000.0) << "\n";
    std::cout << "Output RTF: "
              << elapsed / (result.size()/22050.0) << "\n";
    std::cout << "Mean: " << mean << " ms\n";
    std::cout << "P95: " << p95 << " ms\n";
    std::cout << "First audio estimate: " << first << " ms\n";

    std::ofstream file(
        "tests/engine_cpp.bin",
        std::ios::binary
    );

    file.write(
        reinterpret_cast<const char*>(result.data()),
        result.size() * sizeof(float)
    );

    bool ok = std::isfinite(rmse)
        && snr > 80
        && noise_cursor == total_noise;

    std::cout << (ok ? "PASS" : "FAIL") << "\n";

    return ok ? 0 : 1;
}
