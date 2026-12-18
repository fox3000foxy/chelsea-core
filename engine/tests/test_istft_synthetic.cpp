/* Synthetic ISTFT round-trip test (recovery for the missing .bin fixtures).
 *
 * The original test_istft.cpp needs tests/{real,imag,reference}_<n>.bin
 * fixtures that do not exist locally. This test instead generates a
 * deterministic time-domain signal, computes its windowed STFT with
 * pocketfft (1024-point FFT, 256 hop, periodic Hann — mirroring
 * src/istft.cpp), lays the spectrum out as [bins][frames] exactly as
 * chelsea::istft expects, and checks that istft() reconstructs the
 * original samples (offset by the 512-sample pad the implementation trims).
 *
 * No fixture files, models, or private data are required.
 */
#include "istft.hpp"
#include "pocketfft_hdronly.h"

#include <cmath>
#include <complex>
#include <cstdint>
#include <iostream>
#include <vector>

namespace {

constexpr size_t FFT = 1024;
constexpr size_t HOP = 256;
constexpr size_t PAD = FFT / 2;
constexpr size_t BINS = FFT / 2 + 1;

std::vector<float> window() {
    std::vector<float> w(FFT);
    for (size_t i = 0; i < FFT; ++i)
        w[i] = static_cast<float>(
            0.5 - 0.5 * std::cos(6.283185307179586 * i / FFT));
    return w;
}

std::vector<float> signal(size_t n, uint32_t seed) {
    std::vector<float> x(n);
    uint32_t s = seed;
    for (size_t i = 0; i < n; ++i) {
        s = (s * 1103515245u + 12345u) & 0x7fffffffu;
        x[i] = static_cast<float>(
            (static_cast<double>(s) / 1073741824.0 - 1.0) * 0.5);
    }
    return x;
}

bool check_frames(size_t frames) {
    const size_t length = FFT + (frames - 1) * HOP;
    const auto x = signal(length, 777);
    const auto w = window();

    std::vector<float> real(BINS * frames, 0.0f);
    std::vector<float> imag(BINS * frames, 0.0f);
    std::vector<float> seg(FFT);
    std::vector<std::complex<float>> spec(BINS);

    for (size_t t = 0; t < frames; ++t) {
        for (size_t i = 0; i < FFT; ++i)
            seg[i] = x[t * HOP + i] * w[i];
        pocketfft::r2c<float>(
            {FFT}, {sizeof(float)}, {sizeof(std::complex<float>)},
            size_t(0), true, seg.data(), spec.data(), 1.0f, 1);
        for (size_t k = 0; k < BINS; ++k) {
            real[k * frames + t] = spec[k].real();
            imag[k * frames + t] = spec[k].imag();
        }
    }

    auto out = chelsea::istft(real.data(), imag.data(), frames);
    const size_t expected = length - 2 * PAD;
    if (out.size() != expected) {
        std::cerr << "Frames=" << frames << " length mismatch: got "
                  << out.size() << " expected " << expected << "\n";
        return false;
    }

    double error = 0, signal_power = 0, maxerr = 0;
    for (size_t i = 0; i < out.size(); ++i) {
        const double ref = x[PAD + i];
        const double d = static_cast<double>(out[i]) - ref;
        error += d * d;
        signal_power += ref * ref;
        maxerr = std::max(maxerr, std::abs(d));
    }
    const double rmse = std::sqrt(error / out.size());
    const double snr = 10 * std::log10(
        signal_power / std::max(error, 1e-30));

    const bool ok = std::isfinite(rmse) && snr > 60 && maxerr < 0.01;
    std::cout << "Frames=" << frames
              << " | RMSE=" << rmse
              << " | Max=" << maxerr
              << " | SNR=" << snr << " dB"
              << " | " << (ok ? "PASS" : "FAIL") << "\n";
    return ok;
}

} // namespace

int main() {
    bool passed = true;

    // Degenerate input: fewer than 2 frames yields no output.
    if (!chelsea::istft(nullptr, nullptr, 0).empty() ||
        !chelsea::istft(nullptr, nullptr, 1).empty()) {
        std::cerr << "frames<2 must return empty\n";
        passed = false;
    }

    for (size_t frames : {size_t{2}, size_t{16}, size_t{64}, size_t{256}})
        passed &= check_frames(frames);

    std::cout << (passed ? "PASS" : "FAIL") << "\n";
    return passed ? 0 : 1;
}
