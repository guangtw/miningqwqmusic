import { INSTALL_PLAYER_BACK } from './PlayerBack';
import { INSTALL_PLAYER_MOTION } from './PlayerMotion';

export const SETTINGS_PATH = '/.well-known/mining-harmony-connection-settings';

// Applies only inside the HarmonyOS Web component, including pages from an existing site.
export const INSTALL_LAYOUT = `(function install() {
  if (self !== top) return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install, { once: true });
    return;
  }
  if (window.recordStoreSyncLayout) { window.recordStoreSyncLayout(); return; }
  const root = document.documentElement;
  const sides = ['top','right','bottom','left'];
  const style = document.createElement('style');
  style.id = 'record-store-window-style';
  const inset = side => '--harmony-safe-' + side + ':max(env(safe-area-inset-' + side +
    ', 0px),var(--harmony-window-' + side + ', 0px))';
  style.textContent = [
    ':root {' + sides.map(inset).join(';') + '}',
    'body { padding-top: var(--harmony-safe-top); padding-inline: var(--harmony-safe-left) var(--harmony-safe-right); }',
    '.app .player { bottom: max(var(--deck-gap), var(--harmony-safe-bottom)); left: max(var(--deck-gap), var(--harmony-safe-left)); right: max(var(--deck-gap), var(--harmony-safe-right)); }',
    '@media (min-width: 861px) { .app .player:not(.np-open) { left: calc(var(--sidebar) + var(--harmony-safe-left)); } }',
    '.app .nowplaying { padding: var(--harmony-safe-top) var(--harmony-safe-right) var(--harmony-safe-bottom) var(--harmony-safe-left); }',
    '.app .drawer { top: max(var(--deck-gap), var(--harmony-safe-top)); right: max(var(--deck-gap), var(--harmony-safe-right)); }',
    '.app .main { scroll-padding-bottom: var(--harmony-safe-bottom); }'
  ].join(' ');
  function repairHead() {
    if (!document.head) return;
    if (style.parentNode !== document.head) {
      const copy = document.head.querySelector('#record-store-window-style');
      if (copy) copy.replaceWith(style);
      else document.head.append(style);
    }
    let viewport = document.querySelector('meta[name="viewport"]');
    if (!viewport) {
      viewport = document.createElement('meta');
      viewport.name = 'viewport';
      viewport.content = 'width=device-width,initial-scale=1';
      document.head.append(viewport);
    }
    if (!viewport.content.split(',').some(v => v.trim() === 'viewport-fit=cover')) {
      viewport.content = viewport.content.split(',').filter(v => !v.trim().startsWith('viewport-fit='))
        .concat('viewport-fit=cover').join(',');
    }
  }
  const syncTheme = () => window.recordStoreBars?.setDarkTheme(getComputedStyle(root).colorScheme === 'dark');
  function syncLayout() {
    repairHead();
    try {
      const pixels = JSON.parse(window.recordStoreBars?.getInsets?.() || '[]');
      sides.forEach((side, i) => {
        if (Number.isFinite(pixels[i])) root.style.setProperty('--harmony-window-' + side,
          pixels[i] / window.devicePixelRatio + 'px');
      });
    } catch {}
    syncTheme();
  }
  window.recordStoreSyncLayout = syncLayout;
  syncLayout();
  const headObserver = new MutationObserver(repairHead);
  function watchHead() {
    headObserver.disconnect();
    if (!document.head) return;
    repairHead();
    headObserver.observe(document.head, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['content', 'name']
    });
  }
  watchHead();
  new MutationObserver(watchHead).observe(root, { childList: true });
  window.addEventListener('pageshow', syncLayout);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncLayout(); });
  ${INSTALL_PLAYER_BACK};
  ${INSTALL_PLAYER_MOTION};
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTheme);
  if (location.protocol !== 'https:') return;
  // Both the mobile profile and the desktop settings route render the same settings form.
  function addConnectionField(form) {
    if (!form || form.querySelector('[data-harmony-connection]')) return;
    const field = document.createElement('div');
    field.className = 'field';
    field.dataset.harmonyConnection = '';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '网站地址';
    const group = document.createElement('div');
    const link = document.createElement('a');
    link.className = 'btn';
    link.href = '${SETTINGS_PATH}';
    link.textContent = '更改网站地址';
    group.append(link);
    field.append(label, group);
    form.prepend(field);
  }
  const mount = node => {
    if (node.nodeType !== 1) return;
    const picker = node.matches('.qp-standalone') ? node : node.querySelector('.qp-standalone');
    if (picker) addConnectionField(picker.closest('.form'));
  };
  mount(document.body);
  new MutationObserver(changes => {
    for (const change of changes) for (const node of change.addedNodes) mount(node);
  }).observe(document.body, { childList: true, subtree: true });
})()`;
