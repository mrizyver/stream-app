#include "pcm.h"
#include <cassert>

int main() {
    const std::int16_t stereo[] = {-32768, 32767, 16384, -16384};
    float samples[4];
    convertPacket(stereo, samples, 4, false);
    assert(samples[0] == -1.0f && samples[1] == 32767.0f / 32768.0f);
    assert(samples[2] == 0.5f && samples[3] == -0.5f);
    convertPacket(nullptr, samples, 4, true);
    for (float sample : samples) assert(sample == 0.0f);
}
