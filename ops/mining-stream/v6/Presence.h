#pragma once
#include "Analysis.h"

namespace local6 {
// Independent, phase-aligned mono sends from the analysis window. Parallel
// processing leaves the original transient and stereo difference intact.
class Presence {
    float lowPower = 0, lowBed = 0, dc = 0, leadPower = 0, average = 0;
    float vowel = 0, bias = 0;
  public:
    void add(const Block& sends, Block& audio) {
        for (int i = 0; i < 2 * Hop; i += 2) {
            // Saturate only the extracted fundamentals. Scale to the
            // local envelope, remove DC, and bound the added overtone
            // even on the first bass attack or a very quiet recording.
            float bass = sends[i], power = bass * bass;
            lowPower += (power > lowPower ? .004f : .00028f) * (power - lowPower);
            lowBed += .00015f * (lowPower - lowBed);
            // Keep the front of a kick above a continuous bass note. Do
            // not drive the whole mix into the limiter on sustained subs.
            float punch = ramp(lowPower / (lowBed + .00006f), 1.35f, 3.5f);
            float harmonic = .19f * power / std::sqrt(2.f * lowPower + power + .0004f);
            dc += .0056f * (harmonic - dc);
            // Follow a syllable with a short envelope against the phrase.
            // Restore the softer sustain while keeping belted notes back.
            float lead = sends[i + 1], energy = lead * lead;
            leadPower += (energy > leadPower ? .0034f : .00034f) * (energy - leadPower);
            average += .000042f * (leadPower - average);
            float fill = average / (average + leadPower + .00005f);
            // Enrich the lower, sustained partials without exciting the
            // sibilants. The color path is AC coupled, independent of bass.
            vowel += .139f * (lead - vowel);
            float body = .12f * sq(vowel) / std::sqrt(sq(vowel) + 2.f * leadPower + .00015f);
            bias += .015f * (body - bias);
            float center = (.24f + .58f * fill) * lead + (body - bias) +
                           .13f * punch * bass + (harmonic - dc);
            audio[i] += center;
            audio[i + 1] += center;
        }
    }
};
} // namespace local6
