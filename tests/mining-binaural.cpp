// g++ -std=c++17 -O2 -mavx2 -mfma -Iops/mining-stream tests/mining-binaural.cpp -o /tmp/test-room
// Standalone test. No private model or recordings needed.
#include "v6/Binaural.h"
#include "v6/Presence.h"
#include <memory>

// Exercise the parallel return by itself. A centered send must never
// introduce a side signal. Measure whole periods after envelope settling.
double harmonic(int channel, double hz) {
    using namespace local6;
    Presence focus;
    std::complex<double> second{};
    double dc = 0;
    const double omega = 2 * std::acos(-1.) * hz / 48000;
    constexpr int settle = 300, stop = settle + 100;
    for (int block = 0; block < stop + 20; ++block) {
        Block send{}, out{};
        if (block < stop) {
            for (int i = 0; i < Hop; ++i)
                send[2 * i + channel] = .5f * float(std::sin(omega * (block * Hop + i)));
        }
        focus.add(send, out);
        for (int i = 0; i < Hop; ++i) {
            const double v = out[2 * i];
            require(v == out[2 * i + 1] && std::abs(v) < .6);
            if (block >= settle && block < stop) {
                second += v * std::polar(1., -2 * omega * (block * Hop + i));
                dc += v;
            }
            if (block == stop + 19) require(std::abs(v) < 1.e-7);
        }
    }
    require(std::abs(dc) / 48000 < 1.e-6);
    return 2 * std::abs(second) / 48000;
}

int main() {
    using namespace local6;
    Block silence{};
    Presence{}.add(Block{}, silence);
    for (float v : silence) require(v == 0.f);
    const double bass = harmonic(0, 75), voice = harmonic(1, 350);
    require(bass > .005 && bass < .045 && voice > .002 && voice < .025);
    require(harmonic(1, 7000) < voice * .08);
    Tone sibilant{};
    sibilant.init(7000, 0);
    require(sibilant.vocal == 0.f && sibilant.foundation == 0.f);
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
        Complex s(0, 1);
        renderer->front(j, 0, s);
        require(s == Complex(0, 1));
        renderer->front(j, .81f, s);
        require(std::abs(s) < 1.15f && std::abs(s) > .3f);
    }
}
