import { request } from '../api/http';
import { api } from '../config/site';
import { compareVersions, type ClientPlatform } from './clientDownloads';
import { createStore } from './store';
import { toast } from './toast';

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

export type ClientUpdate = { platform: Client['platform']; installed?: string; latest: string; fileName: string; url: string; size: number; sha256: string };
export const updateCheck = createStore<{ client?: Client; checking: boolean; manual?: () => void }>({ checking: false });

type Phase = 'idle' | 'downloading' | 'verifying' | 'ready' | 'permission' | 'installing' | 'error';
export type UpdateState = { phase: Phase; version: string; percent: number };
declare global {
  interface Window {
    MiningClientUpdater?: { automaticRestart?: boolean; command(action: 'status' | 'download' | 'install' | 'cancel' | 'upgrade', version?: string): void };
  }
}

export function rememberUpgrade(update: ClientUpdate) {
  try { localStorage.setItem('cph.update.pending.' + update.platform, update.latest); } catch {}
}

export function watchClientUpdates(show: (update: ClientUpdate | null, manual?: boolean) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  identifyClient(client => {
    try {
      const key = 'cph.update.pending.' + client.platform;
      const pendingVersion = localStorage.getItem(key);
      if (client.version && validVersion(pendingVersion) && compareVersions(client.version, pendingVersion) >= 0) {
        localStorage.removeItem(key);
        toast(`已更新至 v${client.version}`);
      }
    } catch {}
    let lastCheck = 0;
    let pending = false;
    const check = async (manual = false) => {
      if (document.hidden || pending || (!manual && Date.now() - lastCheck < 60 * 60_000)) return;
      pending = true;
      updateCheck.set({ checking: true });
      try {
        const release = await request<ClientPlatform>(`${api.paths.clientDownloads}/${client.platform}/latest`, { signal, sameOrigin: true });
        if (signal.aborted) return;
        if (release.platform !== client.platform || !validVersion(release.version)) throw Error('Invalid release');
        // Windows 1.0.0 through 1.0.3 all answered the handshake without a version.
        const newer = compareVersions(release.version, client.version ?? '1.0.3') > 0;
        const artifact = release.artifacts.find(a => a.variant === (client.platform === 'android' ? 'apk' : 'installer'));
        if (!artifact || !/^[\w.-]+$/.test(artifact.fileName) || artifact.url !== '/downloads/clients/' + artifact.fileName) throw Error('Invalid artifact');
        lastCheck = Date.now();
        const update = newer ? { platform: client.platform, installed: client.version, latest: release.version, fileName: artifact.fileName, url: artifact.url, size: artifact.size, sha256: artifact.sha256 } : null;
        if (manual) {
          show(update, true);
          if (!newer) toast(client.version ? '当前已是最新版。' : '暂时没有可确认的新版本。');
        } else show(update);
      } catch { if (manual && !signal.aborted) toast('暂时查不到新版本，请稍后重试。'); }
      finally { pending = false; if (!signal.aborted) updateCheck.set({ checking: false }); }
    };
    updateCheck.set({ client, manual: () => void check(true) });
    const refresh = () => void check();
    document.addEventListener('visibilitychange', refresh, { signal });
    window.addEventListener('online', refresh, { signal });
    void check();
  }, signal);
  return () => { controller.abort(); updateCheck.set({ client: undefined, manual: undefined, checking: false }); };
}
