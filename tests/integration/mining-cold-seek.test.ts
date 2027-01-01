import { afterEach, expect, it, vi } from 'vitest';
import { openSessionMining, prepareSessionMining, releaseSessionMining } from '@/src/lib/music/session-mining';
import type { DecodedSpool } from '@/src/lib/music/mining-stream';

const frames = 180 * 48000;
const { starts, ends, historyFrames } = vi.hoisted(() => ({
  starts: [] as number[], ends: [] as number[], historyFrames: vi.fn<() => number>(),
}));
vi.mock('@/src/lib/music/service', () => ({ getPlaySource: async (trackId: string) => ({
  trackId, url: 'https://fixture.music.126.net/cold', preview: false, durationMs: 180000,
  resolvedVia: 'primary', access: 'free'
}) }));
vi.mock('@/src/lib/music/mining-stream', async original => ({
  ...await original<typeof import('@/src/lib/music/mining-stream')>(),
  get seekHistoryFrames() { return historyFrames(); },
  renderStream: async (_: Response, total: number, signal: AbortSignal, append: (b: Buffer) => Promise<void>,
    _acquire: unknown, save: (b: Buffer) => Promise<void>, source: DecodedSpool) => {
    // Each second carries its own marker. Deliberately hold the canonical render
    // at one second until the session ends, so a prefix-render implementation fails.
    for (let second = 0; second < total / 48000; second++) await source.write(Buffer.alloc(48000 * 8, second));
    source.finish();
    await save(Buffer.alloc(48000 * 6));
    const head = Buffer.alloc(43);
    head.write('fLaC'); head[4] = 128; head.writeUIntBE(34, 5, 3);
    await append(head);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    throw Error('fixture retired');
  },
  renderSeekPcm: async (read: (s: AbortSignal) => AsyncIterable<Buffer>, count: number, signal: AbortSignal,
    _acquire: unknown, save: (b: Buffer) => Promise<void>) => {
    const index = starts.push(frames - count) - 1;
    ends[index] = frames - count;
    for await (const input of read(signal)) {
      const pcm = Buffer.alloc(input.length / 8 * 6);
      for (let i = 0; i < input.length / 8; ++i) pcm.fill(input[i * 8], i * 6, i * 6 + 6);
      ends[index] += pcm.length / 6;
      await save(pcm);
    }
  }
}));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); starts.length = ends.length = 0; });

it.each([24, 8])('serves a cold deep range with %i s of history while the continuous render is stopped', async history => {
  historyFrames.mockReturnValue(history * 48000);
  vi.stubEnv('ACCOUNT_SERVICE_BASE_URL', 'https://accounts.invalid');
  vi.stubGlobal('fetch', async () => Response.json({ code: 0, data: {
    playbackAuthorization: { enabled: true, status: 'active', version: 1 }
  } }));
  const req = new Request('https://echo.invalid', { headers: { cookie: 'mqm_refresh_token=cold' } });
  const src = await prepareSessionMining(req, '77001', 'auto');
  const key = src.url.split('session-')[1].split('.')[0];
  try {
    for (const second of [145, 75]) {
      const h = await openSessionMining(req, '77001', key);
      try { expect(await h.prepareSeek((second + 1) * 48000)).toBeGreaterThanOrEqual((second + 1) * 48000); }
      finally { await h.release(); }
      // A readiness probe alone should not render the entire tail. Probing
      // nearby again must wake the same window, even before a GET arrives.
      await vi.waitFor(() => expect(ends.at(-1)).toBeGreaterThanOrEqual((second + 4) * 48000));
      expect(ends.at(-1)).toBeLessThan((second + 5) * 48000);
      const next = await openSessionMining(req, '77001', key);
      try { expect(await next.prepareSeek((second + 6) * 48000)).toBeGreaterThanOrEqual((second + 6) * 48000); }
      finally { await next.release(); }
      const wave = await openSessionMining(req, '77001', key, true);
      try {
        const bytes = Buffer.alloc(36);
        expect((await wave.file.read(bytes, 0, 36, 44 + second * 288000 + 3)).bytesRead).toBe(36);
        expect(bytes).toEqual(Buffer.alloc(36, second));
        const later = second + 14;
        expect((await wave.file.read(bytes, 0, 36, 44 + later * 288000)).bytesRead).toBe(36);
        expect(bytes).toEqual(Buffer.alloc(36, later));
      } finally { await wave.release(); }
      // First playable window begins four seconds before the requested time.
      const first = (second - 4) * 48000;
      const origin = starts.at(-1)!;
      expect(origin % 211200).toBe(0);
      expect(first - origin).toBeGreaterThanOrEqual(history * 48000);
      expect(first - origin).toBeLessThan(history * 48000 + 211200);
    }
    expect(starts).toHaveLength(2);
  } finally { await releaseSessionMining(req, '77001', key); }
}, 15000);
