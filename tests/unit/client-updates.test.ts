import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from '@/src/frontend/api/http';
import { watchClientUpdates } from '@/src/frontend/lib/clientUpdates';

vi.mock('@/src/frontend/api/http', () => ({ request: vi.fn() }));
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(request).mockReset();
});

function ua(value: string) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(value);
}
function windows(version?: string) {
  ua('Windows NT 10.0');
  const events = new EventTarget();
  vi.stubGlobal('chrome', { webview: Object.assign(events, {
    postMessage: () => events.dispatchEvent(new MessageEvent('message', { data: {
      type: 'desktop-settings', protocol: 1, closeToTray: true, fullScreen: false,
      ...(version === undefined ? {} : { clientVersion: version }),
    } })),
  }) });
}
function release(platform: string, version: string) {
  const variant = platform === 'android' ? 'apk' : 'installer';
  const fileName = platform === 'android' ? 'update.apk' : 'Setup.exe';
  return { platform, version, artifacts: [{ variant, fileName, url: '/downloads/clients/' + fileName }] };
}
describe('native update identification', () => {
  it.each(['Android 15', 'Windows NT 10.0', 'iPhone', 'Android MiningQwQMusicAndroid/1.0.2-beta',
    'OpenHarmony MiningQwQMusicAndroid/1.0.2'])('skips %s without requesting a release', value => {
    ua(value);
    vi.stubGlobal('chrome', { webview: Object.assign(new EventTarget(), { postMessage: vi.fn() }) });
    stop = watchClientUpdates(vi.fn());
    expect(request).not.toHaveBeenCalled();
  });

  it('honors the Harmony native bridge with an Android-compatible UA', () => {
    ua('Android MiningQwQMusicAndroid/1.0.2');
    vi.stubGlobal('recordStoreMedia', {});
    stop = watchClientUpdates(vi.fn());
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, '1.0.3', false], [undefined, '1.0.4', true],
    ['1.0.4', '1.0.4', false], ['1.0.5', '1.0.4', false], ['1.0.4', '1.0.10', true],
  ] as const)('checks Windows %s against %s', async (installed, latest, newer) => {
    windows(installed);
    vi.mocked(request).mockResolvedValue(release('windows', latest));
    const show = vi.fn();
    stop = watchClientUpdates(show);
    await vi.waitFor(() => expect(show).toHaveBeenCalledWith(newer ? expect.objectContaining({ installed, latest }) : null));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retries a failed Android check on reconnect and throttles successful checks', async () => {
    ua('Android MiningQwQMusicAndroid/1.0.8');
    vi.mocked(request).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(release('android', '1.0.8'));
    const show = vi.fn();
    stop = watchClientUpdates(show);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(show).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(show).toHaveBeenCalledWith(null));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(request).toHaveBeenCalledTimes(2);
  });
});
