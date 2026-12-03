// Host reference for the spatial and EQ parity tests.
#include "MemberPcm.h"
#include <fstream>
#include <iostream>
#include <string>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

int main(int argc, char **argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc != 5)
        return 2;
    const int rate = std::stoi(argv[2]);
    const bool spatial = std::string(argv[3]) == "mining";
    mining::Kernels bank;
    std::ifstream kernels(argv[1], std::ios::binary);
    for (auto band : {std::make_pair(bank.center.data(), bank.center.size()),
                      std::make_pair(bank.crossfeed.data(), bank.crossfeed.size()),
                      std::make_pair(bank.surround.data(), bank.surround.size())}) {
        if (!kernels.read(reinterpret_cast<char *>(band.first), band.second * sizeof(float)))
            return 2;
    }
    mining::MemberPcm stage(rate, spatial ? &bank : nullptr, std::string(argv[4]) == "on");
    std::array<float, 766> input;
    auto write = [](const auto &buffer) {
        std::cout.write(reinterpret_cast<const char *>(buffer.data()), buffer.size() * sizeof(float));
    };
    while (std::cin.read(reinterpret_cast<char *>(input.data()), sizeof(input)) || std::cin.gcount()) {
        if (std::cin.gcount() % 8)
            return 2;
        write(stage.process(input.data(), std::cin.gcount() / 8));
    }
    write(stage.finish());
    return std::cout ? 0 : 2;
}
