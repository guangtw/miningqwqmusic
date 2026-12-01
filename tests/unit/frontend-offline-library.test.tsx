import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfflineCacheField } from '@/src/frontend/components/OfflineCacheField';
import { authStore } from '@/src/frontend/lib/account';
import { useOfflineLibrary } from '@/src/frontend/lib/useOfflineLibrary';

const caps = { version: 1, cacheEnabled: true, maxCacheBytes: 128 * 1024 * 1024 };
const row = {
  id: 'test-file', trackId: '101', kind: 'download', status: 'ready', name: '合成音频',
  artist: '', level: 'exhigh', quality: 'lossless', mime: 'audio/wav', bytes: 64, writtenBytes: 64,
  durationMs: 1000, createdAt: 1, lastUsedAt: 1,
};
const empty = { ...caps, entries: [] };
const account = (id: string) => authStore.set({ status: 'authenticated', user: { id, email: id + '@example.test' } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('learns about a late bridge and removes the entry point if its handshake disappears', async () => {
  const view = renderHook(() => useOfflineLibrary(false));
  expect(view.result.current.supported).toBe(false);
  vi.stubGlobal('MiningOffline', { version: 1, request: async (cmd: string) => cmd === 'capabilities' ? caps : empty });
  await act(async () => { window.dispatchEvent(new Event('mining-offline-ready')); });
  await waitFor(() => expect(view.result.current.library?.entries).toEqual([]));

  vi.stubGlobal('MiningOffline', undefined);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(view.result.current.supported).toBe(false));
});

it('keeps an old in-flight list out of the shelf when identity changes twice within one render', async () => {
  account('a');
  let resolveOld: (value: unknown) => void = () => { throw new Error('First list did not start'); };
  let calls = 0;
  vi.stubGlobal('MiningOffline', {
    version: 1,
    request: async (cmd: string) => {
      if (cmd === 'capabilities') return caps;
      if (++calls === 1) return new Promise(resolve => { resolveOld = resolve; });
      return empty;
    },
  });
  const view = renderHook(() => useOfflineLibrary(true));
  await waitFor(() => expect(calls).toBe(1));
  act(() => { account('b'); account('a'); });
  await waitFor(() => expect(view.result.current.library?.entries).toEqual([]));
  await act(async () => { resolveOld({ ...caps, entries: [row] }); });
  expect(view.result.current.library?.entries).toEqual([]);
});

it('waits for the cache switch to read back before saving a new limit', async () => {
  let settings = { ...caps, cacheEnabled: false };
  let hold = false;
  let finishRead: (() => void) | undefined;
  const request = vi.fn(async (cmd: string, data: { enabled: boolean; maxBytes: number }) => {
    if (cmd === 'capabilities') return settings;
    if (cmd === 'set-cache') {
      settings = { ...settings, cacheEnabled: data.enabled, maxCacheBytes: data.maxBytes };
      hold = true;
      return settings;
    }
    if (hold) {
      hold = false;
      await new Promise<void>(resolve => { finishRead = resolve; });
    }
    return { ...settings, entries: [] };
  });
  vi.stubGlobal('MiningOffline', { version: 1, request });
  render(<OfflineCacheField />);
  const toggle = await screen.findByRole('switch', { name: '自动缓存' });
  fireEvent.click(toggle);
  await waitFor(() => expect(finishRead).toBeDefined());
  expect(toggle).toBeDisabled();
  await act(async () => { finishRead!(); });
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '256' } });
  fireEvent.click(screen.getByRole('button', { name: '保存上限' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('set-cache', { enabled: true, maxBytes: 256 * 1024 * 1024 }));
  await act(async () => { finishRead!(); });
});
