(() => {
  'use strict';

  const webview = window.chrome?.webview;
  if (window !== window.top || location.origin !== 'https://echo.miningqwq.cn' || !webview) return;

  const commands = new Set(['capabilities', 'list', 'start', 'find', 'remove', 'set-cache', 'clear-cache', 'invalidate']);
  const pending = new Map();
  function request(command, payload = {}) {
    if (!commands.has(command)) return Promise.reject(new Error('unsupported_command'));
    if (pending.size >= 128) return Promise.reject(new Error('queue_full'));
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('timeout'));
      }, command === 'capabilities' ? 3500 : 30000);
      pending.set(id, { resolve, reject, timer });
      try {
        webview.postMessage({ type: 'offline-request', id, command, payload });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('unsupported_client'));
      }
    });
  }

  webview.addEventListener('message', ({ data }) => {
    if (data?.type !== 'offline-response') return;
    const call = pending.get(data.id);
    if (!call || typeof data.ok !== 'boolean') return;
    clearTimeout(call.timer);
    pending.delete(data.id);
    if (data.ok) call.resolve(data.result);
    else call.reject(new Error(typeof data.error === 'string' ? data.error : 'storage_unavailable'));
  });
  addEventListener('pagehide', () => {
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error('interrupted'));
    }
    pending.clear();
  });

  // A controlling site service worker may fulfill a failed navigation with the
  // existing app/offline/page.tsx and HTTP 200, hiding the failure from WinUI.
  let openingShelf = false;
  function openSavedShelf() {
    if (openingShelf || !window.MiningOffline || location.pathname.startsWith('/__mining_offline__/')) return;
    const title = document.querySelector('main > div > h1');
    const copy = title?.nextElementSibling;
    if (title?.textContent === '当前离线' && copy?.tagName === 'P' &&
        copy.textContent === '网络已断开。你仍可以访问已缓存页面，恢复网络后可继续搜索和播放在线音乐。') {
      openingShelf = true;
      location.replace('/__mining_offline__/index.html');
    }
  }
  addEventListener('DOMContentLoaded', openSavedShelf, { once: true });

  let probing = false;
  let retries = 0;
  async function probe() {
    if (probing || window.MiningOffline) return;
    probing = true;
    try {
      const caps = await request('capabilities');
      if (caps?.version !== 1 || typeof caps.cacheEnabled !== 'boolean' || !Number.isSafeInteger(caps.maxCacheBytes)) return;
      Object.defineProperty(window, 'MiningOffline', { value: Object.freeze({ version: 1, request }) });
      if (document.readyState !== 'loading') openSavedShelf();
      window.dispatchEvent(new Event('mining-offline-ready'));
    } catch (error) {
      // The document-created message can arrive before WebView2 commits the navigation.
      if (error.message === 'timeout' && retries++ < 2) setTimeout(probe, 250);
    } finally {
      probing = false;
    }
  }
  addEventListener('pageshow', probe);
  addEventListener('mining-offline-probe', probe);
  void probe();
})();
