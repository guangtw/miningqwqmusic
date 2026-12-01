import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrateSettings } from '@/src/frontend/lib/settings';
import { describeSound } from '@/src/frontend/lib/soundStatus';
import type { SoundState } from '@/src/frontend/player/sound/engine';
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
  const base: SoundState = { dsp: 'off', failure: null, kernels: 'idle', mining: false, eq: false, contour: null };
  const ctx = { loaded: true, supported: true };

  it('calls original passthrough original', () => {
    expect(describeSound({ mining: false, eq: false }, base, ctx).tone).toBe('plain');
  });

  it('names exactly what is running', () => {
    expect(describeSound({ mining: true, eq: true }, { ...base, dsp: 'on', mining: true, eq: true }, ctx).text).toMatch(/^Mining 声场 \+ 智能均衡/);
    expect(describeSound({ mining: false, eq: true }, { ...base, dsp: 'on', eq: true }, ctx).text).toMatch(/^智能均衡/);
  });

  it('admits when Mining has no kernel instead of pretending', () => {
    const d = describeSound({ mining: true, eq: false }, { ...base, dsp: 'on', kernels: 'missing' }, ctx);
    expect(d).toMatchObject({ tone: 'warn' });
    expect(d.text).toContain('暂不可用');
  });

  it.each([
    ['cors', false],
    ['suspended', true],
    ['worklet', true],
  ] as const)('falls back to original on %s and offers retry=%s', (failure, retry) => {
    const d = describeSound({ mining: true, eq: true }, { ...base, failure }, ctx);
    expect(d).toMatchObject({ tone: 'warn', retry });
    expect(d.text).toContain('原声');
  });
});
