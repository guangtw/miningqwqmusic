// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const script = readFileSync('public/sw.js', 'utf8');
const origin = 'https://echo.miningqwq.cn';

function dispatch(path: string, mode: RequestMode) {
  const fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
  const fallback = new Response('offline page');
  const match = vi.fn().mockResolvedValue(fallback);
  const respondWith = vi.fn<(response: Promise<Response>) => void>();
  const request = { url: origin + path, method: 'GET', mode,
    headers: new Headers(mode === 'navigate' ? undefined : { range: 'bytes=512-1023' }) };
  const listeners = new Map<string, (event: { request: typeof request; respondWith: typeof respondWith }) => void>();
  runInNewContext(script, { URL, fetch, caches: { match }, self: {
    location: { origin }, addEventListener: listeners.set.bind(listeners),
  } });
  listeners.get('fetch')!({ request, respondWith });
  return { fetch, match, fallback, respondWith };
}

it.each([
  ['/__android/offline', 'navigate'],
  ['/__mining_offline__/index.html', 'navigate'],
  ['/__android/audio/cc1ec5cd-ef4d-4ae1-b831-b405bc7f013a', 'no-cors'],
  ['/__mining_offline_media/cc1ec5cd-ef4d-4ae1-b831-b405bc7f013a', 'no-cors'],
  ['/__mining_offline__/media/cc1ec5cdef4d4ae1b831b405bc7f013a', 'no-cors'],
] as const)('leaves %s for the native shell', (path, mode) => {
  const { respondWith, fetch, match } = dispatch(path, mode);
  expect(respondWith).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(match).not.toHaveBeenCalled();
});

it('serves the cached offline page when a regular navigation loses connectivity', async () => {
  const { respondWith, fetch, match, fallback } = dispatch('/', 'navigate');
  expect(fetch).toHaveBeenCalledOnce();
  expect(respondWith).toHaveBeenCalledOnce();
  await expect(respondWith.mock.calls[0][0]).resolves.toBe(fallback);
  expect(match).toHaveBeenCalledWith('/offline');
});
