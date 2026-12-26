#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>

// A silent WASAPI packet can have no backing buffer.
inline void convertPacket(const std::int16_t* input, float* output, std::size_t count, bool silent) {
    if (silent) {
        std::fill_n(output, count, 0.0f);
        return;
    }
    for (std::size_t i = 0; i < count; ++i) output[i] = input[i] / 32768.0f;
}
