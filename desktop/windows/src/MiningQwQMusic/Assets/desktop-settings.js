(() => {
  'use strict';
  if (window.top !== window || location.origin !== 'https://echo.miningqwq.cn' || !window.chrome?.webview) return;
  const bridge = window.chrome.webview;
  const send = (action, value) => bridge.postMessage({ type: 'desktop-action', action, ...(typeof value === 'boolean' ? { value } : {}) });
  let settings = null;
  let scheduled = false;
  let form = null;
  let mounted = [];
  let mountedWithShelf = false;
  const buttons = new Map();

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const option = (label, action, value) => {
    const button = element('button', '', label);
    button.type = 'button';
    button.addEventListener('click', typeof action === 'function' ? action : () => send(action, value));
    return button;
  };
  const openOfflineShelf = () => {
    try {
      sessionStorage.setItem('cph.library.tab', 'offline');
      location.hash = '#/library';
    } catch {
      // The packaged shelf also works when the browser has disabled session storage.
      location.assign('/__mining_offline__/index.html');
    }
  };
  const field = (label, content, help) => {
    const row = element('div', 'field');
    row.dataset.shellSetting = '';
    const body = element('div');
    body.append(content);
    if (help) body.append(element('p', 'help', help));
    row.append(element('span', 'label', label), body);
    return row;
  };
  const choice = (label, options) => {
    const group = element('div', 'seg');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    for (const [text, action, value] of options) {
      const button = option(text, action, value);
      button.setAttribute('role', 'radio');
      buttons.set(`${action}:${value}`, button);
      group.append(button);
    }
    return group;
  };
  const sync = () => {
    scheduled = false;
    const route = location.hash.slice(1);
    const isSettings = route.split('?')[0] === '/settings' || /^\/account\?.*\btab=settings(?:&|$)/.test(route);
    const target = isSettings ? document.querySelector('.main .form') : null;
    if (!settings || !target) { mounted.forEach(node => node.remove()); mounted = []; form = null; buttons.clear(); return; }
    const hasShelf = window.MiningOffline?.version === 1 && !!target.querySelector('#offline-cache-limit');
    if (form !== target || hasShelf !== mountedWithShelf || mounted.some(node => node.parentElement !== target)) {
      mounted.forEach(node => node.remove());
      buttons.clear();
      form = target;
      mountedWithShelf = hasShelf;
      const actions = element('div', 'field-inline');
      actions.append(option('查看下载', hasShelf ? openOfflineShelf : 'downloads'));
      if (hasShelf) actions.append(option('导出记录', 'downloads'));
      actions.append(option('重新加载', 'reload'), option('退出唱片行', 'exit'));
      for (const button of actions.children) button.className = 'btn';
      const lyrics = element('div', 'field-inline');
      const reset = option('重置位置', 'lyricsReset');
      reset.className = 'btn';
      buttons.set('lyricsReset', reset);
      lyrics.append(choice('桌面歌词', [['显示', 'desktopLyrics', true], ['关闭', 'desktopLyrics', false]]),
        choice('桌面歌词位置', [['可拖动', 'lyricsLocked', false], ['锁定', 'lyricsLocked', true]]), reset);
      const windowButtons = element('div', 'seg');
      const fullscreen = option(settings.fullScreen ? '退出全屏' : '进入全屏', 'fullScreen');
      buttons.set('fullScreen', fullscreen);
      windowButtons.append(fullscreen);
      mounted = [
        field('关闭窗口时', choice('关闭窗口时', [['收进托盘', 'closeToTray', true], ['直接退出', 'closeToTray', false]]), '收进托盘后继续播放。可在托盘菜单中控制播放或退出。'),
        ...(settings.windowRadius == null ? [] : [field('窗口圆角',
          choice('窗口圆角', [['跟随系统', 'concentricCorners', false], ['同心圆角', 'concentricCorners', true]]),
          '选择同心圆角后，移到右上角可唤出窗口按钮。更改后需退出唱片行再打开。')]),
        field('桌面歌词', lyrics, '移到歌词上可拖动、切歌或调整字号。锁定后鼠标会穿过歌词，可在这里或托盘菜单解锁。'),
        field('窗口', windowButtons),
        field('应用', actions),
      ];
      target.append(...mounted);
    }
    for (const action of ['closeToTray', 'concentricCorners', 'desktopLyrics', 'lyricsLocked']) {
      for (const value of [true, false]) {
        const button = buttons.get(`${action}:${value}`);
        if (!button) continue;
        const checked = action !== 'concentricCorners' ? settings[action] === value
          : value ? settings.windowRadius >= 40 : settings.windowRadius <= 0;
        if (button.getAttribute('aria-checked') !== String(checked)) {
          button.setAttribute('aria-checked', String(checked));
          button.classList.toggle('on', checked);
        }
        if (action === 'lyricsLocked') button.disabled = !settings.desktopLyrics;
      }
    }
    buttons.get('lyricsReset').disabled = !settings.desktopLyrics;
    const label = settings.fullScreen ? '退出全屏' : '进入全屏';
    if (buttons.get('fullScreen').textContent !== label) buttons.get('fullScreen').textContent = label;
  };
  const schedule = () => { if (!scheduled) { scheduled = true; requestAnimationFrame(sync); } };
  bridge.addEventListener('message', ({ data }) => {
    if (data?.type !== 'desktop-settings' || data.protocol !== 1 || typeof data.closeToTray !== 'boolean' || typeof data.fullScreen !== 'boolean') return;
    settings = { windowRadius: data.windowRadius, closeToTray: data.closeToTray, fullScreen: data.fullScreen, desktopLyrics: data.desktopLyrics === true, lyricsLocked: data.lyricsLocked === true };
    schedule();
  });
  addEventListener('DOMContentLoaded', () => {
    bridge.postMessage({ type: 'desktop-ready' });
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    addEventListener('hashchange', schedule);
    addEventListener('mining-offline-ready', schedule);
    schedule();
  }, { once: true });
})();
