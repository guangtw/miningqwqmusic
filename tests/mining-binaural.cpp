// g++ -std=c++17 -O2 -mavx2 -mfma -Iops/mining-stream tests/mining-binaural.cpp -o /tmp/test-room
// Standalone test. No private model or recordings needed.
#include "v6/Binaural.h"
#include <memory>

int main() {
    using namespace local6;
    Transform transform;
    auto renderer = std::make_unique<Binaural>(transform);
    // Shift two impulses through the block boundary. Check every sample,
    // the ear assignments, overlap and the final silent blocks.
    constexpr int leftAt = Hop - 1, rightAt = Hop + 1;
    for (int n = 0; n < 14; ++n) {
        Block input{}, output{};
        if (n == 0) input[2 * (Hop - 1)] = 1;
        if (n == 1) input[3] = -.5f;
        renderer->add(input, output);
        for (int j = 0; j < 2 * Hop; ++j) {
            auto response = [&](const auto& h, int frame) {
                const int i = 2 * (n * Hop - frame) + j;
                return i < 0 || i >= int(std::size(h)) ? 0. : h[i] / 65536.;
            };
            double expected = response(measured::left, leftAt) - .5 * response(measured::right, rightAt);
            require(std::abs(output[j] - expected) < 1.e-7);
        }
    }
    for (int j = 0; j < Bins; ++j) {
        Complex m(1, 0), s(0, 1);
        renderer->front(j, 0, m, s);
        require(m == Complex(1, 0) && s == Complex(0, 1));
        renderer->front(j, .61f, m, s);
        require(std::abs(m) < 1.05f && std::abs(s) < 1.1f);
    }
}
