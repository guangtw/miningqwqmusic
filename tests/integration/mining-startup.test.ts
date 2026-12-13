import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { miningAudio, miningSource } from '@/src/lib/music/mining-assets';
import { prepareSessionMining, releaseSessionMining, warmNextMining } from '@/src/lib/music/session-mining';
import { requestContext } from '@/src/lib/music/request-context';

const { lookup, render } = vi.hoisted(() => ({ lookup: vi.fn(), render: vi.fn() }));
vi.mock('@/src/lib/music/service', () => ({ getPlaySource: lookup }));
vi.mock('@/src/lib/music/mining-stream', async original => ({
  ...await original<typeof import('@/src/lib/music/mining-stream')>(), renderStream: render,
}));
const request = (token = 'listener', range = 'bytes=0-32767') =>
  new Request('https://echo.invalid/audio', { headers: { cookie: 'mqm_refresh_token=' + token, range } });
let version: number, expired: boolean;
const cleanups: (() => Promise<void>)[] = [];
async function prepare(id: string) {
  const src = await prepareSessionMining(request(), id, 'auto');
  const name = src.url.split('/').at(-1)!;
  const key = name.slice(8, -5);
  cleanups.push(() => releaseSessionMining(request(), id, key));
  return { name, key };
}
beforeEach(() => {
  version = 1;
  expired = false;
  vi.stubEnv('ACCOUNT_SERVICE_BASE_URL', 'https://accounts.invalid');
  vi.stubGlobal('fetch', async (input: string | URL) => String(input).startsWith('https://accounts.invalid')
    ? Response.json({ code: 0, data: { playbackAuthorization: { enabled: true, status: 'active', version } } })
    : new Response(null, { status: expired ? 403 : 200 }));
  lookup.mockImplementation(async (trackId: string) => ({
    trackId, url: 'https://fixture.music.126.net/' + trackId, preview: false, durationMs: 120000,
    resolvedVia: 'primary', access: 'free',
  }));
  render.mockImplementation(async (_input: Response, _frames: number, signal: AbortSignal, append: (b: Buffer) => Promise<void>) => {
    const prefix = Buffer.alloc(32768);
    prefix.write('fLaC'); prefix[4] = 128; prefix.writeUIntBE(34, 5, 3);
    await append(prefix);
    // The rest of the song never arrives. A whole-file wait must fail this test.
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    throw Error('closed');
  });
});
afterEach(async () => {
  for (const release of cleanups.splice(0)) await release();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it('only releases the owner\'s startup wait when the continuous render has enough data', async () => {
  let advance!: (pcm: Buffer) => Promise<void>;
  const original = render.getMockImplementation()!;
  render.mockImplementationOnce(async (...args) => {
    advance = args[5];
    return original(...args);
  });
  const { name } = await prepare('87004');
  const probe = (token: string) => miningAudio(new Request('https://echo.invalid/audio?buffer=1', {
    method: 'HEAD', headers: { cookie: 'mqm_refresh_token=' + token }
  }), '87004', name);
  expect((await probe('other')).status).toBe(404);
  await advance(Buffer.alloc(28800));
  const result = probe('listener');
  await advance(Buffer.alloc(288000 * 3));
  const ready = await result;
  expect(ready.status).toBe(204);
  expect(ready.headers.get('x-mining-rendered-frames')).toBe('148800');
});

it('serves a bounded decoder probe before FLAC completion, without exposing the URL to another listener', async () => {
  const { name } = await prepare('87001');
  expect((await miningAudio(request('other'), '87001', name)).status).toBe(404);
  const response = await miningAudio(request(), '87001', name);
  expect(response.status).toBe(206);
  expect(response.headers.get('content-range')).toBe('bytes 0-32767/*');
  expect((await response.arrayBuffer()).byteLength).toBe(32768);
});

it.each(['same', 'changed', 'expired'])('warms one low-priority URL without rendering and rechecks the %s grant or URL', async scenario => {
  const { name, key } = await prepare('87002');
  await warmNextMining(request(), '87002', key, '87003', 'auto');
  await (await miningAudio(request(), '87002', name)).arrayBuffer();
  await warmNextMining(request('other'), '87002', key, '87003', 'auto');
  expect(lookup).toHaveBeenCalledTimes(1);
  const next = lookup.getMockImplementation()!;
  lookup.mockImplementationOnce((id: string) => {
    expect(requestContext()).toMatchObject({ priority: 3, budget: { remaining: 5 } });
    return next(id);
  });
  await warmNextMining(request(), '87002', key, '87003', 'auto');
  await warmNextMining(request(), '87002', key, '87004', 'auto');
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(render).toHaveBeenCalledTimes(1);
  if (scenario === 'changed') version++;
  if (scenario === 'expired') {
    expired = true;
    const res = await miningSource(request(), '87003', '1');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ retryable: true, retryAfterSeconds: 1 });
    expired = false;
  }
  await prepare('87003');
  expect(lookup).toHaveBeenCalledTimes(scenario === 'same' ? 2 : 3);
  expect(render).toHaveBeenCalledTimes(2);
});
