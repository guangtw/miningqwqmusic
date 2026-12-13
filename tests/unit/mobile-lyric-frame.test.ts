import { lyricShift, shownAt, type Frame } from '@/desktop/mobile/lyricFrame';

const frame: Frame = {
  line: { timeMs: 1000, text: '第一句', translation: 'First' },
  following: [{ timeMs: 4000, text: '第二句' }, { timeMs: 7000, text: '...' }],
  title: '歌名', artist: '歌手', status: 'playing', position: 1000, locked: false, open: false, intro: false, above: false,
  style: { size: 2, ink: 0, two: true, plate: false },
};

describe('floating lyric line', () => {
  it('turns to the next line on its own clock and shows what follows when there is no translation', () => {
    expect(shownAt(frame, 3999)).toMatchObject({ line: { text: '第一句' }, second: 'First', next: false, endMs: 4000 });
    expect(shownAt(frame, 4000)).toMatchObject({ line: { text: '第二句' }, second: '♪', next: true, endMs: 7000 });
    expect(shownAt(frame, 60_000)).toMatchObject({ line: { text: '♪' }, second: '', endMs: undefined });
  });

  it('shows the song until the first line, and for songs without lyrics', () => {
    expect(shownAt({ ...frame, line: undefined, following: [{ timeMs: 5000, text: '第一句' }] }, 100))
      .toMatchObject({ line: { text: '歌名' }, second: '歌手', endMs: 5000 });
    expect(shownAt({ ...frame, line: undefined, following: undefined }, 100)).toMatchObject({ line: { text: '歌名' }, endMs: undefined });
  });

  it('keeps short lines still and walks long ones from end to end', () => {
    const time = { startMs: 0, endMs: 5000 };
    expect(lyricShift({ overflow: -20, view: 300 }, time, 4000)).toBe(0);
    expect(lyricShift({ overflow: 100, view: 300 }, time, 500)).toBe(0);
    expect(lyricShift({ overflow: 100, view: 300 }, time, 2500)).toBeCloseTo(50);
    expect(lyricShift({ overflow: 100, view: 300 }, time, 4900)).toBe(100);
    expect(lyricShift({ overflow: 100, view: 300, sungX: 200 }, time, 0)).toBe(50);
  });
});
