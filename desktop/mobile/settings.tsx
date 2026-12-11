import { sourceWords } from '../../src/lib/lyrics';
import { canUseWordTiming } from '../../src/frontend/lib/lrc';
import { createRoot, type Root } from 'react-dom/client';
import { MobilePlaybackSettings, mobileOption } from '../../src/frontend/components/MobilePlaybackSettings';

declare global {
  interface Window {
    miningMobileInstalled?: boolean;
    recordStoreMobile?: { option(action: string, enabled: boolean): void; prepare?(): Promise<void> };
  }
}
// Install the shipped controls on hosted versions predating the native feature.
if (window === window.top && !window.miningMobileInstalled) {
  window.miningMobileInstalled = true;
  Object.assign(window, { miningLyricTools: { canUseWordTiming, sourceWords } });
  window.addEventListener('mining-mobile-option', event => {
    const { action, enabled } = (event as CustomEvent).detail;
    window.recordStoreMobile?.option(action, enabled);
  });
  const bridge = window.recordStoreMobile;
  if (typeof bridge?.prepare === 'function') {
    let mix = false;
    window.addEventListener('mining-mobile-options', event => { mix = (event as CustomEvent).detail.mix; });
    const { play, pause } = HTMLMediaElement.prototype;
    const requests = new WeakMap<HTMLMediaElement, object>();
    HTMLMediaElement.prototype.play = async function () {
      if (mix) {
        const token = {};
        const source = this.src;
        requests.set(this, token);
        await bridge.prepare!();
        if (requests.get(this) !== token || source !== this.src) throw new DOMException('Playback superseded', 'AbortError');
      }
      return play.call(this);
    };
    HTMLMediaElement.prototype.pause = function () { requests.delete(this); pause.call(this); };
  }
  let host: HTMLElement | undefined;
  let root: Root | undefined;
  function mount() {
    if (host?.isConnected) return;
    if (root) { root.unmount(); root = undefined; host = undefined; }
    const form = document.querySelector('[aria-label="动画"], [aria-label="自动缓存"]')?.closest('.form');
    if (!form || form.querySelector('[data-mobile-playback-settings]')) return;
    host = document.createElement('div');
    host.style.display = 'contents';
    form.appendChild(host);
    root = createRoot(host);
    root.render(<MobilePlaybackSettings />);
  }
  const start = () => {
    mount();
    new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
    mobileOption('read');
  };
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start, { once: true });
}
