import { describe, expect, it } from 'vitest';
import { mergeWordTimings } from '@/src/lib/music/supplemental-lyrics';
import { displayLines } from '@/src/frontend/lib/lrc';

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
  it('keeps source word times and leaves untimed, estimated and whole-phrase rows static', () => {
    const [timedLine] = mergeWordTimings(originals, timed);
    const estimated = { ...timedLine, estimated: true };
    const phrase = { ...originals[2], words: [{ text: originals[2].text, startMs: 9000, endMs: 13000 }] };
    const rows = displayLines({trackId: 'x', lines: [timedLine, originals[1], estimated, phrase]});
    expect(rows.map(line => line.words)).toEqual([timedLine.words, undefined, undefined, undefined]);
  });
});
