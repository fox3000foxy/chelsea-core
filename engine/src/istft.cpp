#include "istft.hpp"
#include "pocketfft_hdronly.h"

#include <algorithm>
#include <cmath>
#include <complex>

namespace voracle {

constexpr size_t FFT = 1024;
constexpr size_t HOP = 256;
constexpr size_t PAD = FFT / 2;
constexpr size_t BINS = FFT / 2 + 1;

std::vector<float> istft(
    const float* real,
    const float* imag,
    size_t frames
) {
    if (frames < 2)
        return {};

    static const auto window = [] {
        std::vector<float> w(FFT);

        for (size_t i = 0; i < FFT; ++i)
            w[i] = static_cast<float>(
                0.5 - 0.5 * std::cos(
                    6.283185307179586 * i / FFT
                )
            );

        return w;
    }();

    const size_t length = FFT + (frames - 1) * HOP;

    std::vector<float> audio(length, 0);
    std::vector<float> envelope(length, 0);

    std::vector<std::complex<float>> spectrum(BINS);
    std::vector<float> frame(FFT);

    for (size_t t = 0; t < frames; ++t) {

        for (size_t k = 0; k < BINS; ++k) {
            spectrum[k] = {
                real[k * frames + t],
                imag[k * frames + t]
            };
        }

        pocketfft::c2r<float>(
            {FFT},
            {sizeof(std::complex<float>)},
            {sizeof(float)},
            size_t(0),
            false,
            spectrum.data(),
            frame.data(),
            1.0f / FFT,
            1
        );

        const size_t start = t * HOP;

        for (size_t i = 0; i < FFT; ++i) {
            audio[start + i] += frame[i] * window[i];
            envelope[start + i] += window[i] * window[i];
        }
    }

    std::vector<float> output(length - 2 * PAD);

    for (size_t i = 0; i < output.size(); ++i) {
        output[i] = audio[i + PAD] /
            std::max(envelope[i + PAD], 1e-11f);
    }

    return output;
}

}
