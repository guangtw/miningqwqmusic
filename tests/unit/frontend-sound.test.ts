import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { migrateSettings } from '@/src/frontend/lib/settings';
import { describeSound } from '@/src/frontend/lib/soundStatus';
import { KERNEL_SHA256 } from '@/src/frontend/player/sound/kernels';

const root = resolve(__dirname, '../..');
const frozen = (name: string) => readFileSync(resolve(root, 'docs/mining-spatial/frozen', name), 'utf8').replaceAll('\r\n', '\n');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const hashes = JSON.parse(readFileSync(resolve(root, 'docs/mining-spatial/sha256.json'), 'utf8')).hashes as Record<string, string>;

describe('frozen Mining DSP', () => {
  it('ships the three frozen worklets byte-for-byte, in the order of the frozen page', () => {
    const shipped = readFileSync(resolve(root, 'public/audio/mining-dsp.worklet.js'), 'utf8');
    const parts = ['smart-eq.worklet.js', 'comparison.worklet.js', 'contour.worklet.js'].map(frozen);
    expect(shipped).toBe(parts.join(''));
    for (const name of ['smart-eq.worklet.js', 'comparison.worklet.js', 'contour.worklet.js']) expect(sha(frozen(name))).toBe(hashes[name]);
  });

  it('only accepts the frozen kernel bank', () => {
    expect(KERNEL_SHA256).toBe(hashes['kernel-bank']);
  });

  it('ships the exact frozen kernel bank with all seven sample rates', () => {
    const bank = readFileSync(resolve(root, 'public/audio/mining-kernels.json'), 'utf8');
    expect(sha(bank)).toBe(KERNEL_SHA256);
    expect(Object.entries(JSON.parse(bank)).map(([rate, kernels]) => [Number(rate), (kernels as string[]).length]))
      .toEqual([32000, 44100, 48000, 88200, 96000, 176400, 192000].map(rate => [rate, 3]));
  });
});

describe('settings migration', () => {
  it.each(['jyeffect', 'sky', 'dolby', 'jymaster'] as const)('restores a retired %s preference as Hi-Res original sound', quality => {
    const s = migrateSettings({ quality, eq: true });
    expect(s).toMatchObject({ quality: 'hires', sound: 'original', eq: true });
  });

  it('keeps EQ independent and only lets Mining ride on Hi-Res', () => {
    expect(migrateSettings({ quality: 'hires', sound: 'mining' })).toMatchObject({ sound: 'mining', eq: false });
    expect(migrateSettings({ quality: 'lossless', sound: 'mining', eq: true })).toMatchObject({ quality: 'lossless', sound: 'original', eq: true });
    expect(migrateSettings({ quality: 'exhigh' })).toMatchObject({ sound: 'original', eq: false });
  });
});

describe('sound status', () => {
  it('reports ordinary playback even when an EQ preference is saved', () => {
    expect(describeSound(false, true, 'idle').tone).toBe('plain');
  });

  it('distinguishes a prepared Mining asset from a pending or unavailable one', () => {
    expect(describeSound(true, false, 'ready')).toMatchObject({ tone: 'on', retry: false });
    expect(describeSound(true, true, 'ready').text).toContain('均衡');
    expect(describeSound(true, true, 'resolving').tone).toBe('plain');
    expect(describeSound(true, true, 'unavailable')).toMatchObject({ tone: 'warn', retry: true });
  });
});

describe('Mining resolver metadata', () => {
  const data = {
    trackId: '101', eq: false, preview: false, renderVersion: 'mining-b-48k-v1',
    frames: 480001, sampleRate: 48000, durationMs: 480001 * 1000 / 48000,
    url: '/api/music/track/101/mining/0-' + 'a'.repeat(64) + '.wav',
  };
  const read = async (patch: Partial<typeof data>) => {
    const { music } = await import('@/src/frontend/api/music');
    const response = Response.json({ code: 0, data: { ...data, ...patch } });
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    try {
      return await music.miningSource(data.trackId, data.eq, new AbortController().signal);
    } finally {
      transport.mockRestore();
    }
  };

  it('accepts frame-exact duration, including a fractional millisecond', async () => {
    expect(await read({})).toMatchObject(data);
  });

  it.each([
    { trackId: '102' }, { eq: true }, { preview: true }, { sampleRate: 44100 }, { frames: 0 },
    { durationMs: 2000 }, { renderVersion: 'obsolete' },
    { url: 'https://cdn.example.test/101.wav' }, { url: data.url.replace('/101/', '/102/') },
    { url: data.url.replace('/0-', '/1-') }, { url: data.url + '?token=temporary' },
  ])('rejects mismatched or incomplete asset metadata %j', async patch => {
    await expect(read(patch)).rejects.toThrow();
  });
});
