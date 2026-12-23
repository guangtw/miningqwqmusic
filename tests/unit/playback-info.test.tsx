import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const snapshot = vi.hoisted(() => vi.fn(() => ['未载入']));
vi.mock('@/src/frontend/player/player', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/frontend/player/player')>(),
  playbackSnapshot: snapshot,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reads only on opening or refreshing and copies only the visible snapshot', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const { SettingsPanel } = await import('@/src/frontend/views/SettingsView');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<SettingsPanel />);
    expect(snapshot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('查看播放信息'));
    await screen.findByText('未载入');
    snapshot.mockReturnValue(['网页音频', '播放中']);
    fireEvent.click(screen.getByText('刷新读数'));
    expect(screen.getByText(/网页音频/)).toBeTruthy();
    fireEvent.click(screen.getByText('复制播放信息'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('网页音频\n播放中'));
    await screen.findByText('已复制');
    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByText('复制播放信息'));
    await screen.findByText('请手动选择上面的文字复制');
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
});
