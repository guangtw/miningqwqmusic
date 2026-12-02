import { describe, expect, it } from 'vitest';
import { activeLineIndex, canUseWordTiming, displayLines, splitCredits, wordProgress, type DisplayLine } from '@/src/frontend/lib/lrc';

const line = (timeMs: number, text: string): DisplayLine => ({ timeMs, text });

describe('splitCredits', () => {
  it('moves the leading credit lines out of the lyrics', () => {
    const { credits, lines } = splitCredits([line(0, '作词：某人'), line(0, '作曲 : 另一人'), line(0, 'Arranger: X'), line(9000, '清晨的光'), line(14000, '针尖划过')]);
    expect(credits).toEqual([
      { role: '作词', name: '某人' },
      { role: '作曲', name: '另一人' },
      { role: 'Arranger', name: 'X' },
    ]);
    expect(lines.map((l) => l.text)).toEqual(['清晨的光', '针尖划过']);
  });

  it('leaves a colon inside the song alone', () => {
    const input = [line(1000, '清晨的光'), line(5000, '作词：这句其实是歌词')];
    expect(splitCredits(input)).toEqual({ credits: [], lines: input });
  });

  it('keeps everything when every line looks like a credit', () => {
    const input = [line(0, '作词：某人'), line(0, '作曲：某人')];
    expect(splitCredits(input)).toEqual({ credits: [], lines: input });
  });
});

describe('word timing', () => {
  const words = [
    { text: '快', startMs: 1000, endMs: 1100 },
    { text: '慢唱', startMs: 1700, endMs: 3900 },
    { text: '。', startMs: 3900, endMs: 3900 },
  ];
  const progress = (t: number) => words.map((w) => wordProgress(w, t));

  it('tracks media time through unequal syllables, a pause, a sustain and seeks in both directions', () => {
    expect(progress(1050)).toEqual([0.5, 0, 0]);
    expect(progress(1100)).toEqual([1, 0, 0]);
    expect(progress(1600)).toEqual([1, 0, 0]);
    expect(progress(2800)).toEqual([1, 0.5, 0]);
    expect(progress(3900)).toEqual([1, 1, 1]);
    expect(progress(950)).toEqual([0, 0, 0]);
    expect(progress(2800)).toEqual([1, 0.5, 0]);
  });

  it('keeps repeated LRC lines and translations at their original line times without adding words', () => {
    const lines = [line(1000, '重唱'), line(3200, '重唱')];
    const lyric = { trackId: 'recording', lines, translatedLines: [line(3200, 'Again')] };
    const shown = displayLines(lyric);
    expect(shown).toEqual([lines[0], { ...lines[1], translation: 'Again' }]);
    expect(activeLineIndex(shown, 3199)).toBe(0);
    expect(activeLineIndex(shown, 3200)).toBe(1);
  });

  it('falls back to lines for unverified recordings, previews and incompatible durations', () => {
    const primary = { resolvedVia: 'primary' as const, preview: false, duration: 200000 };
    const lyric = { trackId: 'recording', lines: [{ ...line(1000, '快慢唱。'), words }] };
    expect(canUseWordTiming(primary, 200100)).toBe(true);
    const matched = { ...primary, resolvedVia: 'unblock' as const, catalogFileMatch: true };
    expect(canUseWordTiming(matched, 200100)).toBe(true);
    expect(canUseWordTiming({ ...matched, preview: true }, 200100)).toBe(false);
    expect(canUseWordTiming(matched, 210000)).toBe(false);
    for (const source of [
      { ...primary, resolvedVia: 'unblock' as const },
      { ...primary, resolvedVia: 'grace' as const },
      { ...primary, resolvedVia: null },
      { ...primary, preview: true },
      { ...primary, duration: 150000 },
    ]) {
      const allowed = canUseWordTiming(source, 200000);
      expect(allowed).toBe(false);
      expect(displayLines(lyric, allowed)).toEqual([line(1000, '快慢唱。')]);
    }
    expect(lyric.lines[0].words).toBe(words);
  });
});
