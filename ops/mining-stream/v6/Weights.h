#pragma once
#include <cmath>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <vector>

namespace local6 {
using Values = std::vector<float>;

inline void require(bool valid) {
    if (!valid)
        throw std::runtime_error("invalid stream or model");
}

// A sequential little-endian format for x86-64. Shapes are checked against a
// concrete network, never used as an arbitrary graph or allocation request.
class Weights {
    std::ifstream file;
    void read(void* p, size_t count) {
        require(static_cast<bool>(file.read(static_cast<char*>(p), static_cast<std::streamsize>(count))));
    }

  public:
    explicit Weights(const char* name) : file(name, std::ios::binary) {
        static_assert(sizeof(float) == 4);
        require(file.is_open());
    }
    uint32_t number() {
        uint32_t n;
        read(&n, 4);
        return n;
    }
    void check(int expected) { require(number() == static_cast<uint32_t>(expected)); }
    void tag(const char (&expected)[9]) {
        char actual[8];
        read(actual, 8);
        require(!std::memcmp(actual, expected, 8));
    }
    int profileVersion() {
        char actual[8];
        read(actual, 8);
        if (!std::memcmp(actual, "MQCPRO08", 8))
            return 8;
        if (!std::memcmp(actual, "MQCPRO04", 8))
            return 4;
        if (!std::memcmp(actual, "MQCPRO03", 8))
            return 3;
        if (!std::memcmp(actual, "MQCPRO02", 8))
            return 2;
        require(!std::memcmp(actual, "MQCPRO01", 8));
        return 1;
    }
    void vector(float* ptr, size_t n) {
        read(ptr, 4 * n);
        for (size_t i = 0; i < n; i++)
            require(std::isfinite(ptr[i]) && std::abs(ptr[i]) < 1.e6f);
    }
    void array(Values& data, size_t n) {
        data.resize(n);
        vector(data.data(), n);
    }
    void end() { require(file.peek() == EOF && !file.bad()); }
};
} // namespace local6
