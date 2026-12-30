import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { miningAudio, miningSource } from '@/src/lib/music/mining-assets';
import { MiningScheduler } from '@/src/lib/music/mining-scheduler';
import { prepareSessionMining, releaseSessionMining, warmNextMining } from '@/src/lib/music/session-mining';
import { requestContext } from '@/src/lib/music/request-context';
import { NextRequest } from 'next/server';
import { POST as accountPost } from '@/app/api/account/[...path]/route';
import { GET as miningGet, POST as miningPost } from '@/app/api/music/track/[id]/mining/[asset]/route';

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

it('only exposes measured spectra to the current authorized session without starting another render', async () => {
  const id = '87009';
  const { key } = await prepare(id);
  const send = render.mock.calls[0][7];
  const line = 'G 1 ' + '-203 '.repeat(30) + '-215 '.repeat(29) + '-9999\r\n';
  send(Buffer.from(line.slice(0, 81)));
  send(Buffer.from(line.slice(81)));
  const get = (owner = 'listener', start = '1') => miningGet(
    new Request('https://echo.invalid/audio?start=' + start, { headers: request(owner).headers }),
    { params: Promise.resolve({ id, asset: 'session-' + key + '.gains' }) });
  const response = await get();
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({ start: 1, rows: [[...Array(30).fill(-20.3), ...Array(29).fill(-21.5), null]], end: false });
  expect((await get('other')).status).toBe(404);
  expect((await get('listener', '-1')).status).toBe(400);
  version++;
  expect((await get()).status).toBe(404);
  expect(render).toHaveBeenCalledTimes(1);
});

it('keeps an existing web player across two real proxy refreshes but never a login or a failed refresh', async () => {
  const id = '87005';
  const first = 'a'.repeat(64), second = 'b'.repeat(64), third = 'c'.repeat(64);
  const src = await prepareSessionMining(request(first), id, 'auto');
  const name = src.url.split('/').at(-1)!;
  const key = name.slice(8, -5);
  cleanups.push(async () => {
    for (const token of [first, second, third]) await releaseSessionMining(request(token), id, key);
  });
  const check = async (token: string) => {
    const response = await miningAudio(request(token), id, name);
    await response.body?.cancel();
    return response.status;
  };
  async function rotate(from: string, to: string, action = 'refresh', status = 200) {
    const original = globalThis.fetch;
    const cookie = 'mqm_refresh_token=' + to + '; Path=/; Secure; HttpOnly';
    vi.stubGlobal('fetch', async () => Response.json({ code: status === 200 ? 0 : 5203 }, { status, headers: { 'set-cookie': cookie } }));
    try {
      const res = await accountPost(new NextRequest('https://echo.invalid/api/account/auth/' + action, {
        method: 'POST', headers: { cookie: 'mqm_refresh_token=' + from },
      }), { params: Promise.resolve({ path: ['auth', action] }) });
      expect(res.status).toBe(status);
      expect(res.headers.get('set-cookie')).toContain(cookie);
    } finally { vi.stubGlobal('fetch', original); }
  }
  expect(await check(first)).toBe(206);
  await rotate(first, second, 'login');
  expect(await check(second)).toBe(404);
  await rotate(first, second, 'refresh', 401);
  expect(await check(second)).toBe(404);
  await rotate(first, second);
  expect(await check(second)).toBe(206);
  expect(await check(first)).toBe(404);
  await rotate(second, third);
  expect(await check(second)).toBe(404);
  expect(await check(third)).toBe(206);
  expect(await check('unrelated')).toBe(404);
  expect((await prepareSessionMining(request(third), id, 'auto')).url).toBe(src.url);
  expect(render).toHaveBeenCalledTimes(1);
  version++;
  expect(await check(third)).toBe(404);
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

it('resumes a disconnected FLAC at the exact byte while the rest of the song is still rendering', async () => {
  const id = '87010';
  const { name } = await prepare(id);
  const append = render.mock.calls[0][3];
  const more = Buffer.alloc(512 * 1024);
  for (let i = 0; i < more.length; i++) more[i] = i % 251;
  const offset = 306770;
  const range = 'bytes=' + offset + '-';
  expect((await miningAudio(request('other', range), id, name)).status).toBe(404);
  const retry = miningAudio(request('listener', range), id, name);
  await append(more);
  const response = await retry;
  expect(response.status).toBe(206);
  expect(response.headers.get('content-range')).toBe('bytes 306770-557055/*');
  expect(Buffer.from(await response.arrayBuffer()).equals(more.subarray(offset - 32768))).toBe(true);
  const bounded = await miningAudio(request('listener', 'bytes=306770-307002'), id, name);
  expect(bounded.headers.get('content-range')).toBe('bytes 306770-307002/*');
  expect(Buffer.from(await bounded.arrayBuffer()).equals(more.subarray(offset - 32768, 307003 - 32768))).toBe(true);
  expect(render).toHaveBeenCalledTimes(1);
}, 2000);

it('does not keep rendering a skipped recording after an ineligible cache request', async () => {
  const id = '87011';
  const { key, name } = await prepare(id);
  const manifest = await miningAudio(new Request('https://echo.invalid/audio?cache=manifest', {
    headers: request().headers,
  }), id, name);
  expect(manifest.status).toBe(404);
  await releaseSessionMining(request(), id, key);
  expect(render.mock.calls[0][2].aborted).toBe(true);
});

it('yields paused work to new listeners and only honors the latest owner activity', async () => {
  const id = '87012';
  const { name } = await prepare(id);
  const acquire = render.mock.calls[0][4];
  const scheduler = vi.spyOn(MiningScheduler.prototype, 'acquire');
  const activity = (state: string, order: number, owner = 'listener') => miningPost(
    new Request('https://echo.invalid/audio?activity=' + state + '&ms=7000&order=' + order, {
      method: 'POST', headers: request(owner).headers,
    }), { params: Promise.resolve({ id, asset: name }) });
  try {
    const release = await acquire(10 * 48000);
    const priority = scheduler.mock.calls.at(-1)![0];
    release();
    expect(priority()).toBe(10);
    await activity('pause', 1);
    expect(priority()).toBe(25);
    await activity('resume', 5, 'other');
    expect(priority()).toBe(25);
    await activity('resume', 3);
    await activity('pause', 2);
    expect(priority()).toBeLessThanOrEqual(3);
    expect(priority()).toBeGreaterThan(1);
    expect(render).toHaveBeenCalledTimes(1);
  } finally { scheduler.mockRestore(); }
});

it('keeps only the latest unfinished eligible cache writer across rapid skips', async () => {
  const first = new AbortController(), second = new AbortController();
  const writer = async (id: string, signal: AbortSignal) => {
    const { name } = await prepare(id);
    const url = 'https://fixture.music.126.net/' + id;
    lookup.mockResolvedValueOnce({ trackId: id, access: 'free', preview: false, url, offline: { url } });
    const result = miningAudio(new Request('https://echo.invalid/audio?cache=manifest', {
      headers: request().headers, signal,
    }), id, name);
    await vi.waitFor(() => expect(lookup).toHaveBeenLastCalledWith(id, expect.objectContaining({ forOffline: true })));
    return { result };
  };
  try {
    const a = await writer('87013', first.signal);
    const b = await writer('87014', second.signal);
    expect(render.mock.calls[0][2].aborted).toBe(false);
    await prepare('87015');
    expect(render.mock.calls[0][2].aborted).toBe(true);
    expect((await a.result).status).toBe(404);
    expect(render.mock.calls[1][2].aborted).toBe(false);
    second.abort();
    expect((await b.result).status).toBe(404);
    expect(render.mock.calls[1][2].aborted).toBe(true);
    expect(render.mock.calls[2][2].aborted).toBe(false);
  } finally { first.abort(); second.abort(); }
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
