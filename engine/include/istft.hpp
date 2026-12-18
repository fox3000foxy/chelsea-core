#pragma once

#include <vector>
#include <cstddef>

namespace voracle {

std::vector<float> istft(
    const float* real,
    const float* imag,
    std::size_t frames
);

}
