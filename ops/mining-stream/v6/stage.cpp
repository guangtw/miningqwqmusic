// 48 kHz stereo f32le in, exact-length s24le out. No per-track state survives.
// The output time origin is the same as the input, including for short files.
#include "Timbre.h"
#include "Temporal.h"
#include "Balance.h"
#include "PeakGuard.h"
#include "GainMeter.h"
#include <charconv>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace local6 {
// Optional timing record on stderr only. The normal pipe contract and the
// sample data do not depend on the clock.
struct Metrics {
    using Clock = std::chrono::steady_clock;
    Clock::time_point start;
    double opened = 0, loaded = 0, firstInput = 0, firstOutput = 0;
    double time() const { return std::chrono::duration<double>(Clock::now() - start).count(); }
    void report() const {
        if (std::getenv("MQ_STAGE_STATS"))
            std::fprintf(
                stderr, "{\"opened\":%.7f,\"loaded\":%.7f,\"input\":%.7f,\"output\":%.7f,\"elapsed\":%.7f}\n",
                opened, loaded, firstInput, firstOutput, time());
    }
};
static Metrics metrics;
class Output {
    std::unique_ptr<GainMeter> meter;
    mining::PeakGuard guard;
    float trim;
    int skip;
    unsigned char raw[6 * Hop];
    int next = 0;
    bool sent = false;
    void finishBlock() {
        if (!next)
            return;
        require(static_cast<int>(std::fwrite(raw, 1, next, stdout)) == next);
        if (!sent) {
            require(std::fflush(stdout) == 0);
            metrics.firstOutput = metrics.time();
            sent = true;
        }
        next = 0;
    }
    void sample(float l, float r, bool valid = true) {
        require(std::isfinite(l) && std::isfinite(r));
        l *= trim;
        r *= trim;
        guard.process(l, r, valid);
        if (skip > 0) {
            skip--;
            return;
        }
        if (meter) meter->wet(l, r);
        for (auto v : {l, r}) {
            require(std::isfinite(v) && std::abs(v) < 1);
            uint32_t q = static_cast<uint32_t>(std::clamp(std::lround(v * 8388608.f), -8388608L, 8388607L));
            raw[next++] = static_cast<unsigned char>(q);
            raw[next++] = static_cast<unsigned char>(q >> 8);
            raw[next++] = static_cast<unsigned char>(q >> 16);
        }
        if (next == 6 * Hop)
            finishBlock();
    }

  public:
    explicit Output(const Profile& c) : guard(c.mixer.enabled), trim(c.headroom), skip(guard.latency()) {
        if (std::getenv("MQ_STAGE_GAINS")) meter = std::make_unique<GainMeter>();
    }
    void dry(const Block& wave, int frames) {
        if (meter) meter->dry(wave.data(), frames);
    }
    void emit(const Block& wave, int frames) {
#ifdef LAB6_REFERENCE
        require(static_cast<int>(std::fwrite(wave.data(), 8, frames, stdout)) == frames);
#else
        for (int i = 0; i < frames; i++)
            sample(wave[2 * i], wave[2 * i + 1]);
#endif
    }
    void finish() {
#ifndef LAB6_REFERENCE
        for (int j = 0; j < guard.latency(); j++)
            sample(0, 0, false);
        finishBlock();
        if (meter) meter->finish();
#endif
        require(std::fflush(stdout) == 0);
    }
};

class Renderer {
    CompactNet net;
    Profile c;
    Transform fft;
    int frames, length, lookahead, now = 0;
    Analysis analysis;
    History<Spectra> spectra;
    Contours contours;
    std::unique_ptr<Temporal> temporal;
    std::unique_ptr<Direction> direction;
    Timbre timbre;
    Balance balance;
    Output out;
    int count(int t) const { return std::min(Hop, frames - t * Hop); }

  public:
    Renderer(Weights& source, int target)
        : net(source), c(source), frames(target), length((frames + Hop - 1) / Hop),
          lookahead(net.future + Contours::delay + c.window + c.taper + 3), analysis(net, c, fft),
          spectra(lookahead + 1, length + 3), contours(c, length + 3), timbre(c, length + 3, fft),
          balance(c, length, lookahead), out(c) {
        if (c.mixer.enabled) {
            temporal = std::make_unique<Temporal>(source, c, length + 3);
            direction = std::make_unique<Direction>(source);
        }
        source.end();
    }

    void push(const Block& block) {
        if (now < length) {
            out.dry(block, count(now));
            balance.dry(now, block, count(now));
        }
        int ready = now - net.future;
        if (now < length + 3)
            analysis.run(now, block, spectra[now]);
        if (ready < length + 3) {
            const auto* logit = net.step(now, length + 3);
            if (ready >= 0) {
                analysis.collect(logit, contours.raw(ready), spectra[ready]);
#ifdef LAB6_MASKS
                require(std::fwrite(analysis.ratio().data(), 4, 320, stdout) == 320);
#endif
            }
        }
#ifndef LAB6_MASKS
        contours.advance(ready);
        int i = ready - Contours::delay;
        if (i >= 0 && i < length + 3) {
            auto& z = spectra[i];
            timbre.measure(i, z, false);
            contours.apply(i, z);
            if (direction)
                direction->estimate(contours.raw(i), z);
            timbre.measure(i, z, true);
        }
        if (temporal)
            temporal->advance(i, spectra);
        i -= c.window;
        if (i >= 0 && i < length + 3)
            timbre.update(i);
        i -= c.taper;
        if (i >= 0 && i < length + 3) {
            const auto& buf = timbre.synthesize(i, spectra);
            if (i >= 3)
                balance.wet(i - 3, buf, count(i - 3));
        }
        int t = now - lookahead;
        balance.advance(t);
        t -= Balance::delay;
        if (t >= 0 && t < length)
            out.emit(balance.apply(t), count(t));
#endif
        now++;
    }
    void drain() {
        const Block zeros{};
#ifdef LAB6_MASKS
        while (now < length + 3 + net.future)
            push(zeros);
        require(std::fflush(stdout) == 0);
#else
        while (now < length + lookahead + Balance::delay)
            push(zeros);
        out.finish();
#endif
    }
};
} // namespace local6

int main(int argc, char** argv) try {
    using namespace local6;
    metrics.start = Metrics::Clock::now();
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    _mm_setcsr(_mm_getcsr() | 0x8040u);
    require(argc == 3);
    const char* end = argv[2] + std::strlen(argv[2]);
    int target = 0;
    auto result = std::from_chars(argv[2], end, target);
    require(result.ec == std::errc{} && result.ptr == end && target >= 1 && target <= 1200 * 48000);
    Weights params(argv[1]);
    metrics.opened = metrics.time();
    auto stage = std::make_unique<Renderer>(params, target);
    metrics.loaded = metrics.time();
    int input = 0;
    Block buf;
    while (size_t size = std::fread(buf.data(), 1, 8 * Hop, stdin)) {
        if (!input)
            metrics.firstInput = metrics.time();
        require(size % 8 == 0);
        int n = static_cast<int>(size / 8);
        for (int i = 0; i < n * 2; i++)
            require(std::isfinite(buf[i]) && std::abs(buf[i]) <= 64.f);
        int used = std::clamp(target - input, 0, n);
        input += n;
        require(input <= target + 48000);
        if (used > 0) {
            std::fill(buf.begin() + 2 * used, buf.end(), 0.f);
            stage->push(buf);
        }
    }
    require(input > 0 && !std::ferror(stdin) && std::abs(input - target) <= 48000);
    stage->drain();
    metrics.report();
    return 0;
} catch (const std::exception& e) {
    std::fprintf(stderr, "%s\n", e.what());
    return 1;
}
