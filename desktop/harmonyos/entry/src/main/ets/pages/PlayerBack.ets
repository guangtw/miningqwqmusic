// Installed in both the packaged player and the configured site's player. Use their
// existing close controls so React owns the history entries and exit animations.
export const INSTALL_PLAYER_BACK = `(() => {
  const panel = () => document.querySelector('.nowplaying.open');
  const selected = p => p.querySelector('.np-actions button[aria-pressed="true"]');
  let previousTabs = [];
  let beforeFocus = null;
  let restoring = false;
  let exiting = false;
  const surfaces = '.q-panel[data-state], .dialog[data-state], .drawer[data-state]';
  const origins = new WeakMap();
  const dialogSteps = new WeakMap();
  const routes = [];
  let returningFrom = '';
  let stopTracking = () => {};

  function topSurface(includeClosing = false) {
    return [...document.querySelectorAll(surfaces)].filter(el =>
      (includeClosing || el.dataset.state !== 'closing') && el.getClientRects().length
    ).sort((a,b) => Number(getComputedStyle(a).zIndex) - Number(getComputedStyle(b).zIndex)).pop();
  }
  // React portals may mount in a later commit. Wait only during a navigation.
  async function waitUntil(read) {
    const end = performance.now() + 1600;
    while (performance.now() < end) {
      await new Promise(requestAnimationFrame);
      const value = read();
      if (value) return value;
    }
  }
  function identity(el) {
    return [el.getAttribute('role'), el.getAttribute('aria-label'), el.getAttribute('aria-labelledby'),
      el.classList.contains('listen-drawer')].join('|');
  }
  async function restoreSurface(entry) {
    if (!entry || !panel()) return;
    const current = topSurface();
    if (current && identity(current) === entry.key) return current;
    if (!entry.reopen) return restoreSurface(entry.parent);
    let button = entry.button;
    if (entry.drawerLabel && !button.isConnected) {
      // A toolbar shortcut can open the drawer directly, even when its original
      // menu item has unmounted. Keep the original parent as the next Back target.
      button = [...document.querySelectorAll('.player button[aria-label]')]
        .find(b => b.getAttribute('aria-label') === entry.drawerLabel) || button;
    }
    if (!button.isConnected) {
      const scope = await restoreSurface(entry.parent);
      if (!scope) return;
      button = [...scope.querySelectorAll('button')].find(b =>
        b.textContent.trim() === entry.label && b.getAttribute('aria-label') === entry.aria);
    }
    if (!button || !panel()) return;
    activate(button);
    const opened = await waitUntil(() => {
      const el = topSurface();
      return el && identity(el) === entry.key && el;
    });
    if (opened) origins.set(opened, entry);
    return opened;
  }

  function activate(button) {
    restoring = true;
    try { button.click(); } finally { restoring = false; }
  }
  document.addEventListener('click', e => {
    if (restoring || !(e.target instanceof Element)) return;
    stopTracking();
    const p = panel();
    if (!p) { previousTabs = []; beforeFocus = null; return; }
    const surface = e.target.closest(surfaces);
    const parent = surface && origins.get(surface);
    const link = e.target.closest('a[href^="#/"]');
    if (link && (p.contains(link) || surface) && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      routes.push({ from: location.href, to: link.href, selected: selected(p), tabs: [...previousTabs], parent });
    }
    const trigger = e.target.closest('button');
    if (surface?.matches('.dialog') && trigger) {
      const steps = dialogSteps.get(surface) || [];
      const tab = trigger.closest('[role="tab"]');
      const previous = tab?.closest('[role="tablist"]')?.querySelector('[aria-selected="true"]');
      if (previous && tab !== previous) {
        if (steps.at(-1) === tab) steps.pop();
        else steps.push(previous);
      } else if (trigger.matches('.login-alt')) {
        if (steps.at(-1) === '.login-alt') steps.pop();
        else steps.push('.login-alt');
      }
      dialogSteps.set(surface, steps);
    }
    if (trigger && (surface || trigger.matches('[aria-haspopup],.player .t-extra'))) {
      const old = topSurface();
      // Only a click that actually opened a different surface gets a return record.
      // Picking a quality, sending, downloading, seeking, etc. creates no record.
      const remember = () => {
        const next = topSurface();
        if (!next || next === old || origins.has(next)) return;
        const label = trigger.textContent.trim();
        // Only replay controls whose sole action is to open UI. A submit, send,
        // authentication or playback action must never run a second time on Back.
        const reopen = trigger.matches('[aria-haspopup],.player .t-extra,.t-menu-item.new') ||
          ['一起听','分享给好友','登录'].includes(label) && !trigger.closest('form');
        origins.set(next, {
          key: identity(next), parent, button: trigger, label, reopen,
          drawerLabel: next.matches('.drawer') && next.getAttribute('aria-label'),
          aria: trigger.getAttribute('aria-label')
        });
        stopTracking();
      };
      const observer = new MutationObserver(remember);
      observer.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['data-state']});
      const timeout = setTimeout(() => stopTracking(), 450);
      stopTracking = () => { clearTimeout(timeout); observer.disconnect(); stopTracking = () => {}; };
    }
    const button = e.target.closest('.np-actions button[aria-pressed]');
    if (!button || !p.contains(button)) return;
    const prior = selected(p);
    if (matchMedia('(max-width: 860px)').matches && button.textContent.includes('评论')) {
      beforeFocus = prior;
    } else if (button === prior) {
      previousTabs = [];
    } else if (button === previousTabs.at(-1)) {
      previousTabs.pop();
    } else {
      previousTabs.push(prior);
    }
  }, true);
  window.addEventListener('popstate', () => requestAnimationFrame(() => {
    const p = panel();
    if (!p) { previousTabs = []; beforeFocus = null; return; }
    if (beforeFocus && !p.classList.contains('np-focus')) {
      if (p.contains(beforeFocus) && selected(p) !== beforeFocus) activate(beforeFocus);
      beforeFocus = null;
    }
  }));
  window.addEventListener('hashchange', async e => {
    const at = routes.findLastIndex(r => r.from === e.newURL && r.to === e.oldURL);
    if (at < 0 || returningFrom !== e.oldURL) return;
    returningFrom = '';
    const [entry] = routes.splice(at, 1);
    await waitUntil(() => !document.documentElement.dataset.vt);
    if (location.href !== entry.from) return;
    if (!panel()) document.querySelector('.player .mini-vinyl')?.closest('button')?.click();
    const p = await waitUntil(panel);
    if (!p || location.href !== entry.from) return;
    previousTabs = entry.tabs;
    if (entry.selected && p.contains(entry.selected) && selected(p) !== entry.selected) activate(entry.selected);
    await restoreSurface(entry.parent);
  });

  function leaveContent(p, leave) {
    const content = p.querySelector('.np-info-col > :is(.comments,.notes,.lyrics)');
    if (!content || document.documentElement.dataset.motion === 'reduced' ||
        matchMedia('(prefers-reduced-motion: reduce)').matches) {
      leave(); return;
    }
    // Play the visible content's own entry motion backwards. Invisible comment
    // rows may have staggered delays; they must not hold up the return.
    const box = content.getBoundingClientRect();
    const items = content.getAnimations({ subtree: true }).filter(a => {
      if (!['lyrics-in','np-lyrics-in','reveal','fade-in'].includes(a.animationName) || !a.effect?.target) return false;
      const r = a.effect.target.getBoundingClientRect();
      return r.bottom > box.top && r.top < box.bottom;
    });
    const mini = p.querySelector('.np-head .np-mini');
    if (mini) items.push(...mini.getAnimations().filter(a => a.animationName === 'deck-item-in'));
    if (!items.length) { leave(); return; }
    exiting = true;
    for (const a of items) a.reverse();
    Promise.allSettled(items.map(a => a.finished)).then(() => {
      exiting = false;
      if (panel() === p && content.isConnected) leave();
    });
  }
  window.recordStorePlayerBack = () => {
    const vt = document.documentElement.dataset.vt;
    if (vt === 'np-close') return true;
    if (vt === 'np-open') {
      if (!exiting) {
        exiting = true;
        waitUntil(() => document.documentElement.dataset.vt !== 'np-open').then(() => {
          exiting = false;
          if (panel() && document.documentElement.dataset.vt !== 'np-open') window.recordStorePlayerBack();
        });
      }
      return true;
    }
    const p = panel();
    if (!p) { returningFrom = location.href; return false; }
    if (exiting) return true;
    const overlay = topSurface() || topSurface(true);
    if (overlay) {
      if (overlay.dataset.state === 'closing') return true;
      const step = dialogSteps.get(overlay)?.pop();
      const back = typeof step === 'string' ? overlay.querySelector(step) : step;
      if (back && overlay.contains(back)) { activate(back); return true; }
      const returnTo = origins.get(overlay)?.parent;
      if (overlay.matches('.q-panel')) {
        // The menus already dismiss on an outside pointerdown. Do not broadcast
        // Escape: the player behind the menu also handles it.
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      } else {
        const close = overlay.querySelector('.close, .drawer-head button[aria-label="关闭"]');
        if (!close) return false;
        close.click();
      }
      if (returnTo) {
        exiting = true;
        waitUntil(() => !overlay.isConnected).then(() => restoreSurface(returnTo))
          .finally(() => { exiting = false; });
      }
      return true;
    }
    const armed = p.querySelector('.lyrics .lyric-line.armed:not(.active)');
    if (armed) { armed.click(); return true; }
    const focusBack = p.querySelector('.np-head .np-mini');
    if (focusBack) { leaveContent(p, () => focusBack.click()); return true; }
    const current = selected(p);
    if (current) {
      const prior = previousTabs.pop();
      leaveContent(p, () => activate(prior && p.contains(prior) ? prior : current));
      return true;
    }
    const collapse = p.querySelector('.np-head .btn');
    if (!collapse) return false;
    collapse.click();
    return true;
  };
})()`;
