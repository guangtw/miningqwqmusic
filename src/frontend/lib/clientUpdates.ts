import { request } from '../api/http';
import { api } from '../config/site';
import { compareVersions, type ClientPlatform } from './clientDownloads';

type Client = { platform: 'android' | 'windows'; version?: string };
type MessageListener = (event: MessageEvent) => void;
type DesktopBridge = {
  addEventListener(type: 'message', listener: MessageListener): void;
  removeEventListener(type: 'message', listener: MessageListener): void;
  postMessage(message: { type: 'desktop-ready' }): void;
};
const validVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);

function identifyClient(ready: (client: Client) => void, signal: AbortSignal) {
  const ua = navigator.userAgent;
  if (window.top !== window || /OpenHarmony|HarmonyOS/i.test(ua) || 'recordStoreMedia' in window) return;
  const android = /(?:^|\s)MiningQwQMusicAndroid\/(\S+)/.exec(ua);
  if (android) {
    if (validVersion(android[1])) ready({ platform: 'android', version: android[1] });
    return;
  }
  const bridge = (window as Window & { chrome?: { webview?: DesktopBridge } }).chrome?.webview;
  if (!/Windows NT/.test(ua) || !bridge?.addEventListener || !bridge.removeEventListener || !bridge.postMessage) return;
  const receive: MessageListener = ({ data }) => {
    if (data?.type !== 'desktop-settings' || data.protocol !== 1 || typeof data.closeToTray !== 'boolean' ||
        typeof data.fullScreen !== 'boolean' || ('clientVersion' in data && !validVersion(data.clientVersion))) return;
    bridge.removeEventListener('message', receive);
    ready({ platform: 'windows', version: data.clientVersion });
  };
  bridge.addEventListener('message', receive);
  signal.addEventListener('abort', () => bridge.removeEventListener('message', receive), { once: true });
  bridge.postMessage({ type: 'desktop-ready' });
}

export type ClientUpdate = { platform: Client['platform']; installed?: string; latest: string; fileName: string; url: string };

export function watchClientUpdates(show: (update: ClientUpdate | null) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  identifyClient(client => {
    let lastCheck = 0;
    let pending = false;
    const check = async () => {
      if (document.hidden || pending || Date.now() - lastCheck < 60 * 60_000) return;
      pending = true;
      try {
        const release = await request<ClientPlatform>(`${api.paths.clientDownloads}/${client.platform}/latest`, { signal, sameOrigin: true });
        if (signal.aborted || release.platform !== client.platform || !validVersion(release.version)) return;
        // Windows 1.0.0 through 1.0.3 all answered the handshake without a version.
        const newer = compareVersions(release.version, client.version ?? '1.0.3') > 0;
        const artifact = release.artifacts.find(a => a.variant === (client.platform === 'android' ? 'apk' : 'installer'));
        if (!artifact || !/^[\w.-]+$/.test(artifact.fileName) || artifact.url !== '/downloads/clients/' + artifact.fileName) return;
        lastCheck = Date.now();
        show(newer ? { platform: client.platform, installed: client.version, latest: release.version, fileName: artifact.fileName, url: artifact.url } : null);
      } catch { /* 离线时保留播放器，回到前台或恢复网络时再查。 */ }
      finally { pending = false; }
    };
    document.addEventListener('visibilitychange', check, { signal });
    window.addEventListener('online', check, { signal });
    void check();
  }, signal);
  return () => controller.abort();
}
