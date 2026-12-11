import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LyricLine3D, type RunSpec } from '@/src/frontend/immersive/lyrics';

const run = { text: '快慢唱🎵!', family: 'sans-serif', weight: '600', size: 0.2 };

describe('3D lyric material', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: () => ({ width: 20 }), clearRect: vi.fn(), fillText: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('maps absolute cues to the rendered glyphs through holds, gaps and seeks', () => {
    const words: RunSpec['words'] = [
      { text: '快', startMs: 1000, endMs: 1100 },
      { text: '慢唱', startMs: 1600, endMs: 3600 },
      { text: '🎵', startMs: 3900, endMs: 4100 },
      { text: '!', startMs: 4100, endMs: 4100 },
    ];
    const line = new LyricLine3D([{ ...run, words }, { ...run, text: '译文' }], 2);
    const uniforms = line.mesh.material.uniforms;
    const sample = (timeMs: number) => {
      line.setLyricTime(timeMs, true);
      return [uniforms.uProgress.value, uniforms.uSinging.value, uniforms.uTranslationProgress.value];
    };
    expect(sample(1050)).toEqual([0.5, 1, 2]);
    expect(sample(1150)).toEqual([1, 0, 2]);
    expect(sample(1500)).toEqual([1, 0, 2]);
    expect(sample(2600)).toEqual([2, 1, 2]);
    expect(sample(2600)).toEqual([2, 1, 2]);
    expect(sample(4100)).toEqual([5, 0, 2]);
    expect(sample(4000)).toEqual([3.5, 1, 2]);
    expect(sample(900)).toEqual([0, 0, 2]);
    line.setLyricTime(2600, false);
    expect(uniforms.uTranslationProgress.value).toBe(0);
    line.dispose();
  });

  it('lights the entire active LRC line and keeps the upcoming line dim', () => {
    const line = new LyricLine3D([run, { ...run, text: '译文' }], 2);
    const uniforms = line.mesh.material.uniforms;
    line.setLyricTime(1200, true);
    expect(uniforms.uProgress.value).toBe(5);
    expect(uniforms.uTranslationProgress.value).toBe(2);
    expect(uniforms.uSinging.value).toBe(0);
    line.setLyricTime(1100, false);
    expect(uniforms.uProgress.value).toBe(0);
    expect(uniforms.uTranslationProgress.value).toBe(0);
    line.dispose();
  });

  it('uses the translation’s own cues when only the translation is timed', () => {
    const words = [{ text: '译', startMs: 2000, endMs: 2500 }, { text: '文', startMs: 3500, endMs: 4000 }];
    const line = new LyricLine3D([run, { ...run, text: '译文', words }], 2);
    line.setLyricTime(2250, true);
    expect(line.uniforms.uProgress.value).toBe(5);
    expect(line.uniforms.uTranslationProgress.value).toBe(0.5);
    line.dispose();
  });
});
