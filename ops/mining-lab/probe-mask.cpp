// One little-endian double-precision pair of power spectra in, one mask out.
#include "VoiceMask.h"
#include <cstdio>

int main() {
    mining::VoiceMask model;
    mining::VoiceMask::Power mid, side;
    while (std::fread(mid.data(), sizeof(double), mid.size(), stdin) == mid.size()) {
        if (std::fread(side.data(), sizeof(double), side.size(), stdin) != side.size()) return 1;
        const auto ratio = model.infer(mid, side);
        if (std::fwrite(ratio.data(), sizeof(double), ratio.size(), stdout) != ratio.size()) return 1;
    }
    return std::ferror(stdin) || std::fflush(stdout);
}
