import { describe, expect, it } from 'vitest';
import { mergeWordTimings } from '@/src/lib/music/supplemental-lyrics';
import { fillUntimedLines } from '@/src/frontend/lib/lrc';

const originals = [1000, 5000, 9000].map((timeMs, i) => ({ timeMs, text: ['风起，云散', '门前花落', '落日当空'][i] }));
const timed = originals.flatMap(line => [...line.text.replace('，', '')].map((text, i) => {
  const startMs = line.timeMs + 250 + 600 * i;
  return { timeMs: startMs, text, words: [{ text, startMs, endMs: startMs + 220 }] };
}));

describe('supplemental lyric timing', () => {
  it('matches resegmented rows, preserves punctuation and applies a consistent recording offset', () => {
    const merged = mergeWordTimings(originals, timed);
    expect(merged.map(line => line.words?.map(word => word.text).join(''))).toEqual(originals.map(line => line.text));
    expect(merged[0].words?.[0]).toEqual({ text: '风', startMs: 1000, endMs: 1220 });
    expect(merged[1].words?.[2].startMs).toBe(6200);
  });
  it('rejects different takes, partial evidence and unrelated songs', () => {
    expect(mergeWordTimings(originals, timed.slice(0, 2))).toEqual(originals);
    expect(mergeWordTimings(originals.map((line,i) => ({ ...line, timeMs: line.timeMs + i * 2200 })), timed)
      .every(line => !line.words)).toBe(true);
  });
  it('retains real durations, estimates only missing units and skips plain-text lyrics', () => {
    const merged = mergeWordTimings(originals, timed);
    const display = fillUntimedLines([merged[0], originals[1], { timeMs: 32000, text: '停' }]);
    expect(display[0]).toBe(merged[0]);
    expect(display[1].estimated).toBe(true);
    expect(display[1].words?.at(-1)?.endMs).toBeLessThan(10000);
    const plain = originals.map(line => ({ ...line, timeMs: 0 }));
    expect(fillUntimedLines(plain)).toBe(plain);
  });
});
