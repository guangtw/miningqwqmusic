// @vitest-environment node
import { expect, it, vi } from 'vitest';

const { proof } = vi.hoisted(() => ({ proof: vi.fn<() => Buffer>() }));
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  readFileSync: (file: string) => {
    expect(file).toMatch(/[/\\]mining-stream[/\\]seek-history\.bin$/);
    return proof();
  },
}));

it('only accepts the tested native seek history, once per build', async () => {
  const good = Buffer.alloc(4);
  good.writeUInt32LE(384000);
  const cases = [
    [undefined, 24], [Buffer.alloc(4), 24], [good.subarray(0, 3), 24],
    [Buffer.concat([good, good]), 24], [good, 8],
  ] as const;
  for (const [bytes, seconds] of cases) {
    vi.resetModules();
    proof.mockReset().mockImplementation(() => {
      if (!bytes) throw Error('No native build');
      return bytes;
    });
    const { seekHistoryFrames } = await import('@/src/lib/music/mining-stream');
    expect(seekHistoryFrames).toBe(seconds * 48000);
    expect(proof).toHaveBeenCalledOnce();
  }
});
