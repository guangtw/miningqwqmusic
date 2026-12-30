// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CurrentTrackBuffer } from '@/src/frontend/player/currentTrackBuffer';

const path = '/api/music/track/201/mining/session-' + 'c'.repeat(64) + '.flac';
const frames = 480000;
const flac = new Uint8Array(512);
flac.set([102, 76, 97, 67]);
new DataView(flac.buffer).setUint32(22, frames);
for (let i = 42; i < flac.length; ++i) flac[i] = i % 251;
const worker = { state: 'activated', postMessage: vi.fn() };
const head = () => new Response(null, { headers: { 'content-length': String(flac.length) } });
function part(start: number, end: number) {
  const total = end === flac.length ? flac.length : '*';
  return new Response(flac.slice(start, end), { status: 206, headers: {
    'content-type': 'audio/flac', 'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + total,
  } });
}

function receive(state: string, offset: number, end: number, source = worker, ticket = path) {
  const data = { type: 'mining-buffer', state, path: ticket, offset, blob: new Blob([flac.slice(offset, end)]) };
  navigator.serviceWorker.dispatchEvent(Object.assign(new Event('message'), { source, data }));
}
let copy: CurrentTrackBuffer;
const get = vi.fn<(range: string | null, signal: AbortSignal) => Promise<Response>>();
const create = vi.fn((_blob: Blob) => 'blob:listen');
const revoke = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('navigator', { onLine: true, serviceWorker: Object.assign(new EventTarget(), { controller: worker }) });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    if (!(blob instanceof Blob)) throw Error('Expected an audio Blob');
    return create(blob);
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke);
  get.mockReset();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') return new Response(null, { status: 204 });
    expect(url).toBe(path);
    return init.method === 'HEAD' ? head() : get(new Headers(init.headers).get('range'), init.signal!);
  });
  copy = new CurrentTrackBuffer(path, frames, Date.now() + 3600000);
});
afterEach(() => {
  copy.dispose();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('continues a silent worker from the last confirmed offset and verifies the final bytes before playback', async () => {
  receive('receiving', 0, 70);
  copy.setPaused(true, 2500);
  await vi.advanceTimersByTimeAsync(12000);
  receive('receiving', 70, 150);
  await vi.advanceTimersByTimeAsync(14999);
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(part(150, 360)).mockResolvedValueOnce(part(360, 512));
  await vi.advanceTimersByTimeAsync(2);
  expect(get.mock.calls.map(args => args[0])).toEqual(['bytes=150-', 'bytes=360-']);
  expect(copy.readyUrl).toBe('blob:listen');
  expect(new Uint8Array(await create.mock.calls[0][0].arrayBuffer())).toEqual(flac);
  copy.dispose();
  expect(copy.readyUrl).toBeUndefined();
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:listen');
  expect(worker.postMessage).toHaveBeenCalledWith({ type: 'mining-release', path });
});

it('discards out-of-order data and retires a copy on the authorization deadline', async () => {
  receive('ready', 0, 512, worker, path + 'other');
  receive('ready', 0, 512, { ...worker });
  receive('receiving', 0, 100);
  receive('ready', 120, 512);
  receive('ready', 0, 512);
  await vi.advanceTimersByTimeAsync(1);
  expect(copy.readyUrl).toBeUndefined();
  receive('ready', 100, 512);
  await vi.advanceTimersByTimeAsync(1);
  expect(create).toHaveBeenCalledTimes(1);
  expect(copy.readyUrl).toBe('blob:listen');
  vi.setSystemTime(Date.now() + 3600000);
  expect(copy.readyUrl).toBeUndefined();
});

it('rejects clean truncation and an incorrect Content-Range, then resumes when back online', async () => {
  receive('ready', 0, 128);
  copy.setPaused(true, 3000);
  get.mockResolvedValueOnce(part(127, 512)).mockResolvedValueOnce(part(128, 512));
  await vi.advanceTimersByTimeAsync(1300);
  expect(create).not.toHaveBeenCalled();
  Object.assign(navigator, { onLine: false });
  await vi.advanceTimersByTimeAsync(5000);
  expect(get).toHaveBeenCalledTimes(1);
  Object.assign(navigator, { onLine: true });
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(1300);
  expect(get.mock.calls.map(args => args[0])).toEqual(['bytes=128-', 'bytes=128-']);
  expect(copy.readyUrl).toBe('blob:listen');
});

it('keeps a partially read fallback GET when a WebView loses the network twice', async () => {
  function broken(start: number, end: number) {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error('disconnected'));
        controller.enqueue(flac.slice(start, end));
        sent = true;
      },
    });
    return new Response(body, { status: start ? 206 : 200, headers: {
      'content-type': 'audio/flac', ...(start && { 'content-range': 'bytes ' + start + '-511/512' }),
    } });
  }
  get.mockResolvedValueOnce(broken(0, 128)).mockResolvedValueOnce(broken(128, 227)).mockResolvedValueOnce(part(227, 512));
  copy.setPaused(true, 3000);
  await vi.advanceTimersByTimeAsync(12000);
  expect(create).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(get.mock.calls.map(args => args[0])).toEqual([null, 'bytes=128-', 'bytes=227-']);
  expect(new Uint8Array(await create.mock.calls[0][0].arrayBuffer())).toEqual(flac);
});

it('does not start a second download on short pauses, and cancels a recovery on skip', async () => {
  copy.setPaused(true, 1000);
  await vi.advanceTimersByTimeAsync(500);
  copy.setPaused(false, 1000);
  await vi.advanceTimersByTimeAsync(2000);
  expect(get).not.toHaveBeenCalled();
  get.mockImplementationOnce((_range, signal) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  copy.setPaused(true, 2000);
  await vi.advanceTimersByTimeAsync(1500);
  expect(get.mock.calls[0][1].aborted).toBe(false);
  copy.dispose();
  expect(get.mock.calls[0][1].aborted).toBe(true);
  receive('ready', 0, 512);
  await vi.advanceTimersByTimeAsync(30000);
  expect(get).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
});
