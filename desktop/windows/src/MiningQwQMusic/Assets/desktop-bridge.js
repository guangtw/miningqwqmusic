(() => {
  'use strict';
  if (window.top !== window || location.origin !== 'https://echo.miningqwq.cn' || !window.chrome?.webview) return;
  let captionInset = 138;
  let captionHeight = 32;
  // Consume any physical input forwarded by WebView2 in the native caption strip.
  // Keyboard activation has no pointer coordinates and remains available.
  const guardCaption = event => {
    if (document.documentElement.dataset.desktopFullscreen === 'true' ||
        (event.type === 'click' && event.detail === 0) || !captionInset || !captionHeight) return;
    if (event.clientX >= window.innerWidth - captionInset && event.clientX < window.innerWidth &&
        event.clientY >= 0 && event.clientY < captionHeight) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'])
    addEventListener(type, guardCaption, {capture:true, passive:false});
  let captionSignature = '';
  let captionScheduled = false;
  const updateCaption = () => {
    captionScheduled = false;
    const limit = Math.max(0, (window.innerWidth || 0) - captionInset);
    const occupied = [];
    if (document.documentElement.dataset.desktopFullscreen !== 'true') {
      for (const element of document.querySelectorAll('.side a, .side button, .np-head button, header button, [role="dialog"] button')) {
        const r = element.getBoundingClientRect();
        if (r.height > 0 && r.top < 24 && r.bottom > 0 && r.right > 0 && r.left < limit)
          occupied.push([Math.max(0, r.left - 4), Math.min(limit, r.right + 4)]);
      }
    }
    const regions = [];
    let cursor = 0;
    for (const [left, right] of occupied.sort((a, b) => a[0] - b[0])) {
      if (left > cursor) regions.push({ x: cursor, width: left - cursor });
      cursor = Math.max(cursor, right);
    }
    if (limit > cursor && document.documentElement.dataset.desktopFullscreen !== 'true') regions.push({ x: cursor, width: limit - cursor });
    const signature = JSON.stringify(regions);
    if (captionSignature !== signature) { captionSignature = signature; send('caption-layout', { regions: regions.slice(0, 32) }); }
  };
  const scheduleCaption = () => { if (!captionScheduled) { captionScheduled = true; requestAnimationFrame(updateCaption); } };
  const send = (type, payload = {}) => window.chrome.webview.postMessage({ type, ...payload });
  window.MiningClientUpdater = { automaticRestart: true, command: (action, version) => send('client-update', { action, version }) };
  const commands = {
    play: () => document.querySelector('.player .play-btn')?.click(),
    previous: () => document.querySelector('.player [aria-label="上一首"]')?.click(),
    next: () => document.querySelector('.player [aria-label="下一首"]')?.click(),
  };
  window.chrome.webview.addEventListener('message', ({ data }) => {
    if (data.type === 'client-update-state') window.dispatchEvent(new CustomEvent('mining-client-update', { detail: data }));
    if (data.type === 'command' && Object.hasOwn(commands, data.command)) commands[data.command]();
    if (data.type === 'window') {
      document.documentElement.dataset.desktopFullscreen = String(!!data.fullScreen);
      const pixelRatio = window.devicePixelRatio || 1;
      // Let Chromium antialias artwork at the same curve as the shell, before
      // the native compositor clips the rectangular WebView surface.
      const radius = Number.isFinite(data.cornerRadiusPx) ? data.cornerRadiusPx : 0;
      // WebView text scaling can change the number of CSS pixels per DIP.
      // Choose the mode in native units, then align the arcs in CSS pixels.
      document.documentElement.dataset.concentric = String(!!data.concentric && radius > 0 && !data.fullScreen);
      document.documentElement.style.setProperty('--window-radius', `${radius / pixelRatio}px`);
      document.documentElement.style.setProperty('--window-gap', `${Math.round(radius * 0.45) / pixelRatio}px`);
      document.documentElement.style.setProperty('--window-clip', radius > 0 && !data.fullScreen
        ? `inset(0 round ${(radius + 1) / pixelRatio}px)` : 'none');
      captionInset = Number.isFinite(data.captionInsetPx) ? Math.max(0, data.captionInsetPx / pixelRatio) : 138;
      captionHeight = Number.isFinite(data.captionHeightPx) ? Math.max(0, data.captionHeightPx / pixelRatio) : 32;
      document.documentElement.style.setProperty('--caption-inset', `${captionInset}px`);
      scheduleCaption();
    }
  });
  let last = '';
  const publish = () => {
    const title = document.querySelector('.player .np-title')?.textContent || '';
    const artist = document.querySelector('.player .np-artist')?.textContent || '';
    const playing = !!document.querySelector('.player .play-btn.is-playing');
    const theme = document.documentElement.dataset.theme || 'auto';
    const css = getComputedStyle(document.documentElement);
    const palette = Object.fromEntries(['bg', 'surface', 'surface-2', 'ink', 'ink-2'].map(key => [key, css.getPropertyValue(`--${key}`).trim()]));
    const dark = css.colorScheme === 'dark';
    const key = JSON.stringify([title, artist, playing, theme, palette, dark, location.hash]);
    if (last !== key) {
      last = key;
      send('state', { title: title.slice(0, 240), artist: artist.slice(0, 240), playing, theme, dark, palette });
    }
  };
  addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.desktop = 'windows';
    const style = document.createElement('style');
    style.textContent = `
      html { --caption-inset: 138px; overscroll-behavior: none; }
      html[data-desktop="windows"] .app { clip-path: var(--window-clip, none); }
      html[data-desktop="windows"] .main { scrollbar-gutter: auto; scrollbar-width: auto; scrollbar-color: auto; }
      @media (min-width: 861px) {
        html[data-concentric="true"] {
          /* Keep the glass away from both edges. Give compact controls back
             a little space, without a jump when the sidebar folds. */
          --deck-gap: clamp(calc(var(--window-radius) * .4), calc(var(--window-gap) + 1vw - 11px), calc(var(--window-radius) * .5));
        }
        html[data-concentric="true"] .player {
          /* Keep the right edge stationary as the sidebar folds. Use the same
             upper bound as the open deck on exceptionally wide monitors. */
          --sbar: 0px;
          --extra: max(0px, (var(--avail) - 2160px) / 2);
          --bottom-curve: max(18px, var(--window-radius) - var(--edge-bottom) - var(--extra));
          border-radius: 24px 24px var(--bottom-curve) var(--bottom-curve);
          max-width: calc(min(var(--avail), 2160px) - 2 * var(--edge-bottom));
        }
        @supports (color: light-dark(black, white)) {
          html[data-concentric="true"] .player {
            --bar-drop: 0 0 0 0.5px light-dark(rgb(23 26 30 / 6%), rgb(0 0 0 / 20%)),
              0 1px 2px light-dark(rgb(23 26 30 / 5%), rgb(0 0 0 / 24%)),
              0 4px 18px -6px light-dark(rgb(23 26 30 / 19%), rgb(0 0 0 / 48%));
          }
        }
      }
      @media (min-width: 861px) and (max-width: 940px) {
        /* Leave space between the queue and mute when the quality badge is wide. */
        html[data-concentric="true"]:not([data-side-folded]) .player:not(.np-open) .tools .volume {
          width: clamp(30px, calc(50vw - 402px), 64px);
        }
      }
      html[data-desktop-fullscreen="true"] { --caption-inset: 0px; }
      body { overscroll-behavior: none; -webkit-user-select: none; user-select: none; }
      button,a,img { -webkit-user-drag: none; }
      html :is(input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [data-selectable="true"]),
      html :is([contenteditable]:not([contenteditable="false"]), [role="textbox"], [data-selectable="true"]) * {
        -webkit-user-select: text; user-select: text;
      }
      html .np-head { padding-right: max(clamp(var(--gutter), 5vw, 140px), calc(var(--caption-inset) + 12px)); }
      html .keys-section { display: none; }
      @media (max-width: 860px) {
        html .side { padding-right: calc(var(--gutter) + var(--caption-inset)); }
      }
    `;
    document.head.append(style);
    publish();
    setInterval(publish, 1000);
    addEventListener('resize', scheduleCaption);
    addEventListener('scroll', scheduleCaption, { capture: true, passive: true });
    new MutationObserver(scheduleCaption).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    scheduleCaption();
  }, { once: true });
  addEventListener('beforeinstallprompt', event => event.preventDefault());
})();
