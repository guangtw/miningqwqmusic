import { useCallback, useEffect, useRef, useState } from 'react';
import { authStore } from './account';
import {
  hasOfflineAudio, listOfflineAudio, offlineAccountGeneration, offlineAudioError, offlineCapabilities, type OfflineLibrary,
} from './offlineAudio';
import { useStore } from './store';

type Snapshot = { generation: number; library?: OfflineLibrary; error?: Error };

/** 页面只读原生报告的清单；切换账号时立即撤下旧清单，离开页面或切到后台就停止轮询。 */
export function useOfflineLibrary(watchTransfers: boolean) {
  const generation = useStore(authStore, offlineAccountGeneration);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const refreshRef = useRef<() => void>();
  const whenReadRef = useRef<() => Promise<void>>();
  const refresh = useCallback(() => refreshRef.current?.(), []);
  const whenRead = useCallback(() => whenReadRef.current?.() ?? Promise.resolve(), []);

  useEffect(() => {
    let mounted = true;
    let supported = false;
    let reading: Promise<void> | undefined;
    let requested = false;
    let timer: number | undefined;
    const current = () => mounted && generation === offlineAccountGeneration();
    const load = async () => {
      try {
        if (!supported || !hasOfflineAudio()) await offlineCapabilities();
        if (!current()) return;
        supported = true;
        const library = await listOfflineAudio();
        if (!current() || requested) return;
        setSnapshot({ generation, library });
        if (watchTransfers && !document.hidden && library.entries.some(e => e.status === 'queued' || e.status === 'transferring')) {
          timer = window.setTimeout(read, 1500);
        }
      } catch (e) {
        if (!hasOfflineAudio() || (e instanceof Error && e.message === 'unsupported_client')) supported = false;
        if (current()) setSnapshot(supported ? { generation, error: new Error(offlineAudioError(e)) } : undefined);
      }
    };
    const read = () => {
      clearTimeout(timer);
      if (document.hidden || !current()) return;
      if (reading) {
        requested = true;
        return;
      }
      reading = (async () => {
        do {
          requested = false;
          await load();
        } while (requested && current() && !document.hidden);
      })().finally(() => { reading = undefined; });
    };

    refreshRef.current = read;
    whenReadRef.current = () => reading ?? Promise.resolve();
    void read();
    // 旧版 WebView 在页面完成时才注入桥。浏览器只在启动的短窗口内探测。
    const probes = [300, 1200, 3000].map(ms => window.setTimeout(() => { if (!supported) void read(); }, ms));
    const onVisibility = () => { if (document.hidden) clearTimeout(timer); else void read(); };
    window.addEventListener('mining-offline-ready', read);
    window.addEventListener('mining-offline-changed', read);
    window.addEventListener('load', read);
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted = false;
      refreshRef.current = undefined;
      whenReadRef.current = undefined;
      clearTimeout(timer);
      probes.forEach(clearTimeout);
      window.removeEventListener('mining-offline-ready', read);
      window.removeEventListener('mining-offline-changed', read);
      window.removeEventListener('load', read);
      window.removeEventListener('focus', read);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [generation, watchTransfers]);

  const state = snapshot?.generation === generation ? snapshot : undefined;
  return { generation, supported: !!state, library: state?.library, error: state?.error, refresh, whenRead };
}
