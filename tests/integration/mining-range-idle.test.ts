import { afterEach, expect, it, vi } from 'vitest';
import { openSessionMining, prepareSessionMining, releaseSessionMining } from '@/src/lib/music/session-mining';

vi.mock('@/src/lib/music/service', () => ({ getPlaySource: async (trackId: string) => ({
  trackId, url: 'https://fixture.music.126.net/fixture', preview: false, durationMs: 120000,
  resolvedVia: 'primary', access: 'free'
}) }));
vi.mock('@/src/lib/music/mining-stream', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/lib/music/mining-stream')>(),
  renderStream: async (_input: Response, _frames: number, _signal: AbortSignal,
    append: (chunk: Buffer) => Promise<void>, _acquire: unknown, save: (chunk: Buffer) => Promise<void>) => {
    const header = Buffer.alloc(43);
    header.write('fLaC');
    header[4] = 128;
    header.writeUIntBE(34, 5, 3);
    await save(Buffer.alloc(_frames * 6));
    await append(header);
    return 'fixture';
  }
}));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('retains a native session across 75 seconds of buffered playback between HTTP ranges', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.stubEnv('ACCOUNT_SERVICE_BASE_URL', 'https://accounts.invalid');
  vi.stubGlobal('fetch', async () => Response.json({ code: 0, data: {
    playbackAuthorization: { enabled: true, status: 'active', version: 1 }
  } }));
  const req = new Request('https://echo.invalid', { headers: { cookie: 'mqm_refresh_token=fixture', 'x-mining-transport': 'wave' } });
  const track = '88042';
  const src = await prepareSessionMining(req, track, 'auto');
  const key = src.url.split('session-')[1].split('.')[0];
  try {
    expect(src).toMatchObject({ trackId: track, resolvedVia: 'primary' });
    const first = await openSessionMining(req, track, key, true);
    try {
      expect(await first.prepareSeek(80 * 48000)).toBe(120 * 48000);
      await expect(first.prepareSeek(121 * 48000)).rejects.toThrow();
      // Finishing a range at 80 seconds leaves the next request up to 80 seconds away.
      expect((await first.file.read(Buffer.alloc(4096), 0, 4096, 44 + 80 * 288000 - 4096)).bytesRead).toBe(4096);
    } finally { await first.release(); }
    await vi.advanceTimersByTimeAsync(75000);
    const next = await openSessionMining(req, track, key, true);
    try {
      expect((await next.file.read(Buffer.alloc(256), 0, 256, 44 + 80 * 288000)).bytesRead).toBe(256);
    } finally { await next.release(); }
  } finally { await releaseSessionMining(req, track, key); }
  await expect(openSessionMining(req, track, key, true)).rejects.toThrow();
});
