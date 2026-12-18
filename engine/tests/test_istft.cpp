#include "istft.hpp"

#include <iostream>
#include <fstream>
#include <vector>
#include <string>
#include <cmath>
#include <chrono>
#include <algorithm>
#include <stdexcept>

std::vector<float> load(const std::string& path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);

    if (!f)
        throw std::runtime_error("Cannot open " + path);

    const auto bytes = f.tellg();
    std::vector<float> data(bytes / sizeof(float));

    f.seekg(0);
    f.read(
        reinterpret_cast<char*>(data.data()),
        bytes
    );

    return data;
}

int main() {
    bool passed = true;

    for (int n : {16, 24, 28, 32, 64, 256}) {
        auto suffix = std::to_string(n) + ".bin";

        auto real = load("tests/real_" + suffix);
        auto imag = load("tests/imag_" + suffix);
        auto ref = load("tests/reference_" + suffix);

        auto out = voracle::istft(
            real.data(), imag.data(), n
        );

        if (out.size() != ref.size()) {
            std::cerr << "Length mismatch\n";
            return 1;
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

        constexpr int runs = 200;

        auto start = std::chrono::steady_clock::now();

        for (int i = 0; i < runs; ++i)
            out = voracle::istft(
                real.data(), imag.data(), n
            );

        auto end = std::chrono::steady_clock::now();

        double ms =
            std::chrono::duration<double, std::milli>(
                end - start
            ).count() / runs;

        bool ok = std::isfinite(rmse) && snr > 90;
        passed &= ok;

        std::cout
            << "Frames=" << n
            << " | RMSE=" << rmse
            << " | Max=" << maxerr
            << " | SNR=" << snr << " dB"
            << " | Time=" << ms << " ms"
            << " | " << (ok ? "PASS" : "FAIL")
            << "\n";
    }

    return passed ? 0 : 1;
}
